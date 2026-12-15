package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/Azure/azure-sdk-for-go/sdk/azcore"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/policy"
)

// Web PubSub as the control plane uses it: connection URLs for clients (users and daemons) with exactly the roles
// they need, and sending a message to a group as the server.
type realtime interface {
	clientURL(ctx context.Context, userID string, roles []string, lifetime time.Duration) (string, error)
	sendToGroup(ctx context.Context, group string, message any) error
	// Closes every connection of the user, e.g. when the host removes them.
	closeUserConnections(ctx context.Context, userID string) error
}

// Roles for a user in a session: read the daemon's output, send to the daemon, and share their pointer with the other
// users (the pointers group bypasses the daemon).
func userRoles(sessionID string) []string {
	return []string{
		"webpubsub.joinLeaveGroup." + outGroup(sessionID), "webpubsub.sendToGroup." + inGroup(sessionID),
		"webpubsub.joinLeaveGroup." + pointersGroup(sessionID), "webpubsub.sendToGroup." + pointersGroup(sessionID),
	}
}

// Roles for a session's daemon: read the users' input, send output.
func daemonRoles(sessionID string) []string {
	return []string{"webpubsub.joinLeaveGroup." + inGroup(sessionID), "webpubsub.sendToGroup." + outGroup(sessionID)}
}

// Azure Web PubSub's REST API, authenticated with the Function App's managed identity (access keys are off).
type webPubSub struct {
	endpoint   string // https://<name>.webpubsub.azure.com
	hub        string
	credential azcore.TokenCredential
	http       *http.Client
}

const webPubSubAPIVersion = "2024-01-01"

func (w *webPubSub) call(ctx context.Context, method, path string, query url.Values, body []byte) ([]byte, error) {
	token, err := w.credential.GetToken(ctx, policy.TokenRequestOptions{Scopes: []string{"https://webpubsub.azure.com/.default"}})
	if err != nil {
		return nil, err
	}
	query.Set("api-version", webPubSubAPIVersion)
	request, err := http.NewRequestWithContext(ctx, method, w.endpoint+path+"?"+query.Encode(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+token.Token)
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := w.http.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	responseBody, _ := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if response.StatusCode/100 != 2 {
		return nil, fmt.Errorf("web pubsub %s %s: %s: %s", method, path, response.Status, strings.TrimSpace(string(responseBody)))
	}
	return responseBody, nil
}

func (w *webPubSub) clientURL(ctx context.Context, userID string, roles []string, lifetime time.Duration) (string, error) {
	query := url.Values{"userId": {userID}, "role": roles, "minutesToExpire": {strconv.Itoa(int(lifetime / time.Minute))}}
	body, err := w.call(ctx, http.MethodPost, "/api/hubs/"+url.PathEscape(w.hub)+"/:generateToken", query, nil)
	if err != nil {
		return "", err
	}
	var generated struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(body, &generated); err != nil || generated.Token == "" {
		return "", fmt.Errorf("web pubsub returned no token")
	}
	websocket := "wss://" + strings.TrimPrefix(w.endpoint, "https://")
	return websocket + "/client/hubs/" + url.PathEscape(w.hub) + "?access_token=" + url.QueryEscape(generated.Token), nil
}

func (w *webPubSub) closeUserConnections(ctx context.Context, userID string) error {
	path := "/api/hubs/" + url.PathEscape(w.hub) + "/users/" + url.PathEscape(userID) + "/:closeConnections"
	_, err := w.call(ctx, http.MethodPost, path, url.Values{"reason": {"removed by the host"}}, nil)
	return err
}

func (w *webPubSub) sendToGroup(ctx context.Context, group string, message any) error {
	body, err := json.Marshal(message)
	if err != nil {
		return err
	}
	_, err = w.call(ctx, http.MethodPost, "/api/hubs/"+url.PathEscape(w.hub)+"/groups/"+url.PathEscape(group)+"/:send", url.Values{}, body)
	return err
}

// The local Web PubSub emulator (webpubsub-emulator/hub.ts). Clients name their user and roles in the URL, which the
// emulator trusts, and the server sends through its loopback-only REST endpoint.
type emulator struct {
	base string // http://127.0.0.1:<port>
	hub  string
	http *http.Client
}

func (e *emulator) clientURL(ctx context.Context, userID string, roles []string, lifetime time.Duration) (string, error) {
	query := url.Values{"user": {userID}, "role": roles}
	return "ws://" + strings.TrimPrefix(e.base, "http://") + "/client/hubs/" + url.PathEscape(e.hub) + "?" + query.Encode(), nil
}

func (e *emulator) closeUserConnections(ctx context.Context, userID string) error {
	return e.post(ctx, "/api/hubs/"+url.PathEscape(e.hub)+"/users/"+url.PathEscape(userID)+"/:closeConnections", nil)
}

func (e *emulator) post(ctx context.Context, path string, body []byte) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, e.base+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := e.http.Do(request)
	if err != nil {
		return err
	}
	response.Body.Close()
	if response.StatusCode/100 != 2 {
		return fmt.Errorf("emulator %s: %s", path, response.Status)
	}
	return nil
}

func (e *emulator) sendToGroup(ctx context.Context, group string, message any) error {
	body, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return e.post(ctx, "/api/hubs/"+url.PathEscape(e.hub)+"/groups/"+url.PathEscape(group)+"/:send", body)
}
