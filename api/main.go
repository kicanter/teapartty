// The teapartty control plane: sessions (create, join, end), the Web PubSub event handler, and cleanup. In Azure it
// runs on Functions as a custom handler, an HTTP server the Functions host forwards requests to. Locally it runs on
// its own against the Web PubSub emulator, with sessions in memory and daemons as local processes.
//
// TEAPARTTY_MODE=local selects local mode. Otherwise it reads Azure settings (set by infra/functions.tf).
package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"time"

	"github.com/Azure/azure-sdk-for-go/sdk/azidentity"
)

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	slog.SetDefault(log)
	if err := run(log); err != nil {
		log.Error("exiting", "error", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	var s *server
	var err error
	var port string
	if limit := os.Getenv("MAX_HOSTED_SESSIONS"); limit != "" {
		parsed, err := strconv.Atoi(limit)
		if err != nil || parsed < 1 {
			return fmt.Errorf("MAX_HOSTED_SESSIONS must be a positive number, not %q", limit)
		}
		maxHostedSessions = parsed
	}
	local := os.Getenv("TEAPARTTY_MODE") == "local"
	if local {
		s, err = localServer(log)
	} else {
		s, err = azureServer(log)
	}
	// Under the Functions host, listen where it says (in either mode). On its own, local mode uses API_PORT.
	port = os.Getenv("FUNCTIONS_CUSTOMHANDLER_PORT")
	if port == "" && local {
		port = setting("API_PORT", "8082")
	}
	if err != nil {
		return err
	}
	if port == "" {
		return fmt.Errorf("FUNCTIONS_CUSTOMHANDLER_PORT isn't set (run under the Functions host, or set TEAPARTTY_MODE=local)")
	}
	// Loopback only: in Azure the Functions host on the same machine calls us, and locally web/serve.ts does.
	listener, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		return err
	}
	if local {
		go func() {
			for range time.Tick(time.Minute) {
				s.cleanup(context.Background())
			}
		}()
	}
	log.Info("listening", "address", listener.Addr().String(), "local", local)
	return http.Serve(listener, s.routes())
}

func setting(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func required(names ...string) (map[string]string, error) {
	values := map[string]string{}
	for _, name := range names {
		value := os.Getenv(name)
		if value == "" {
			return nil, fmt.Errorf("%s isn't set", name)
		}
		values[name] = value
	}
	return values, nil
}

func azureServer(log *slog.Logger) (*server, error) {
	config, err := required("COSMOS_ENDPOINT", "COSMOS_DATABASE", "COSMOS_CONTAINER", "WEBPUBSUB_ENDPOINT", "WEBPUBSUB_HUB",
		"SUBSCRIPTION_ID", "SESSIONS_RESOURCE_GROUP", "SESSIONS_LOCATION", "SESSION_IMAGE", "SESSION_REGISTRY",
		"SESSION_IDENTITY_ID", "TENANT_ID", "EVENTS_AUDIENCE", "EVENTS_CALLER_OBJECT_ID")
	if err != nil {
		return nil, err
	}
	// The Function App's managed identity.
	credential, err := azidentity.NewDefaultAzureCredential(nil)
	if err != nil {
		return nil, err
	}
	store, err := newCosmosStore(config["COSMOS_ENDPOINT"], config["COSMOS_DATABASE"], config["COSMOS_CONTAINER"], credential)
	if err != nil {
		return nil, err
	}
	sandboxes, err := newContainerSandboxes(config["SUBSCRIPTION_ID"], credential, config["SESSIONS_RESOURCE_GROUP"],
		config["SESSIONS_LOCATION"], config["SESSION_IMAGE"], config["SESSION_REGISTRY"], config["SESSION_IDENTITY_ID"],
		os.Getenv("REGISTRY_ID"))
	if err != nil {
		return nil, err
	}
	endpoint, err := url.Parse(config["WEBPUBSUB_ENDPOINT"])
	if err != nil || endpoint.Scheme != "https" {
		return nil, fmt.Errorf("WEBPUBSUB_ENDPOINT must be an https URL")
	}
	client := &http.Client{Timeout: 15 * time.Second}
	return &server{
		store:     store,
		realtime:  &webPubSub{endpoint: config["WEBPUBSUB_ENDPOINT"], hub: config["WEBPUBSUB_HUB"], credential: credential, http: client},
		sandboxes: sandboxes,
		events:    &entraEventAuth{tenantID: config["TENANT_ID"], audience: config["EVENTS_AUDIENCE"], callerObjectID: config["EVENTS_CALLER_OBJECT_ID"], keys: newEntraKeys(config["TENANT_ID"], client)},
		// Optional: without it, budget alerts are refused (and so never pause anything).
		budget:          &entraWebhookAuth{tenantID: config["TENANT_ID"], audiences: budgetAudiences(os.Getenv("BUDGET_AUDIENCE")), keys: newEntraKeys(config["TENANT_ID"], client)},
		webPubSubOrigin: endpoint.Host,
		log:             log,
		now:             time.Now,
	}, nil
}

func localServer(log *slog.Logger) (*server, error) {
	emulatorURL := setting("EMULATOR_URL", "http://127.0.0.1:8080")
	emulatorAddress, err := url.Parse(emulatorURL)
	if err != nil || emulatorAddress.Scheme != "http" {
		return nil, fmt.Errorf("EMULATOR_URL must be an http URL")
	}
	log.Warn("local mode: sessions are in memory, daemons are local processes, and events aren't authenticated")
	return &server{
		store:           newMemoryStore(),
		realtime:        &emulator{base: emulatorURL, hub: setting("WEBPUBSUB_HUB", "teapartty"), http: &http.Client{Timeout: 5 * time.Second}},
		sandboxes:       newLocalSandboxes(setting("DAEMON", "build/teaparttyd")),
		events:          localEventAuth{},
		budget:          localEventAuth{},
		webPubSubOrigin: emulatorAddress.Host,
		log:             log,
		now:             time.Now,
	}, nil
}

// The budget app registration's client id, and the identifier URI Azure Monitor may address tokens to instead.
func budgetAudiences(clientID string) []string {
	if clientID == "" {
		return nil
	}
	return []string{clientID, "api://" + clientID}
}
