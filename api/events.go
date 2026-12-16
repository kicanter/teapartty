package main

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// Web PubSub tells us about connections by calling /api/v1/events/{event} (its event handler) with the user in the
// ce-userId header. It calls the Function App directly, not through the Static Web App, so these requests aren't
// signed-in users and have to prove they come from our Web PubSub some other way.
type eventAuth interface {
	verify(request *http.Request) error
}

// In Azure: Web PubSub attaches an Entra ID token from its managed identity. It's accepted only if Entra signed it for
// our tenant, it's for our audience, and it was issued to our Web PubSub's identity.
type entraEventAuth struct {
	tenantID       string
	audience       string // the event handler's configured audience (an identity's client id)
	callerObjectID string // our Web PubSub's managed identity
	keys           *entraKeys
}

func (e *entraEventAuth) verify(request *http.Request) error {
	raw, found := strings.CutPrefix(request.Header.Get("Authorization"), "Bearer ")
	if !found {
		return errors.New("no bearer token")
	}
	token, err := jwt.Parse(raw, e.keys.lookup,
		jwt.WithValidMethods([]string{"RS256"}),
		jwt.WithAudience(e.audience),
		jwt.WithExpirationRequired(),
		jwt.WithLeeway(5*time.Minute))
	if err != nil {
		return err
	}
	claims, _ := token.Claims.(jwt.MapClaims)
	issuer, _ := claims["iss"].(string)
	// Managed identity tokens are Entra's v1 format, but accept v2 too.
	if issuer != "https://sts.windows.net/"+e.tenantID+"/" && issuer != "https://login.microsoftonline.com/"+e.tenantID+"/v2.0" {
		return fmt.Errorf("token from issuer %q", issuer)
	}
	if objectID, _ := claims["oid"].(string); objectID != e.callerObjectID {
		return fmt.Errorf("token for %q, not our Web PubSub", objectID)
	}
	return nil
}

// Entra's signing keys for the tenant, fetched from its published JSON Web Key Set and refreshed when a token names a
// key we don't have (Entra rotates them), at most once a minute.
type entraKeys struct {
	url       string
	http      *http.Client
	mutex     sync.Mutex
	keys      map[string]*rsa.PublicKey
	fetchedAt time.Time
}

func newEntraKeys(tenantID string, client *http.Client) *entraKeys {
	return &entraKeys{url: "https://login.microsoftonline.com/" + tenantID + "/discovery/v2.0/keys", http: client}
}

func (k *entraKeys) lookup(token *jwt.Token) (any, error) {
	keyID, _ := token.Header["kid"].(string)
	k.mutex.Lock()
	defer k.mutex.Unlock()
	if key, found := k.keys[keyID]; found && time.Since(k.fetchedAt) < 24*time.Hour {
		return key, nil
	}
	if time.Since(k.fetchedAt) < time.Minute {
		return nil, fmt.Errorf("unknown signing key %q", keyID)
	}
	keys, err := fetchKeys(k.http, k.url)
	if err != nil {
		return nil, err
	}
	k.keys, k.fetchedAt = keys, time.Now()
	if key, found := keys[keyID]; found {
		return key, nil
	}
	return nil, fmt.Errorf("unknown signing key %q", keyID)
}

func fetchKeys(client *http.Client, url string) (map[string]*rsa.PublicKey, error) {
	response, err := client.Get(url)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	var set struct {
		Keys []struct {
			KeyType  string `json:"kty"`
			KeyID    string `json:"kid"`
			Modulus  string `json:"n"`
			Exponent string `json:"e"`
		} `json:"keys"`
	}
	if err := json.NewDecoder(response.Body).Decode(&set); err != nil {
		return nil, err
	}
	keys := map[string]*rsa.PublicKey{}
	for _, key := range set.Keys {
		modulus, modulusErr := base64.RawURLEncoding.DecodeString(key.Modulus)
		exponent, exponentErr := base64.RawURLEncoding.DecodeString(key.Exponent)
		if key.KeyType != "RSA" || modulusErr != nil || exponentErr != nil {
			continue
		}
		keys[key.KeyID] = &rsa.PublicKey{N: new(big.Int).SetBytes(modulus), E: int(new(big.Int).SetBytes(exponent).Int64())}
	}
	return keys, nil
}

// Local dev only: the emulator can't get Entra tokens. main allows this only in local mode, which listens on loopback.
type localEventAuth struct{}

func (localEventAuth) verify(*http.Request) error { return nil }

// Web PubSub's check that we want its events (CloudEvents abuse protection): answer only our own service's origin.
func (s *server) eventsOptions(writer http.ResponseWriter, request *http.Request) {
	if origin := request.Header.Get("WebHook-Request-Origin"); origin == s.webPubSubOrigin {
		writer.Header().Set("WebHook-Allowed-Origin", origin)
		writer.WriteHeader(http.StatusOK)
		return
	}
	writer.WriteHeader(http.StatusForbidden)
}

// From src/libteapartty/lib.odin.
const (
	protocolVersion = 1
	typeUserLeft    = 6
)

func (s *server) event(writer http.ResponseWriter, request *http.Request) {
	if err := s.events.verify(request); err != nil {
		s.log.Warn("rejected an event", "error", err)
		writeError(writer, http.StatusUnauthorized, "not from our Web PubSub")
		return
	}
	event := request.PathValue("event")
	if header := request.Header.Get("ce-eventName"); header != event {
		writeError(writer, http.StatusBadRequest, "event name doesn't match the path")
		return
	}
	who, err := parseScopedID(request.Header.Get("ce-userId"))
	if err != nil {
		// Not one of ours (every token we mint is session-scoped). Nothing to do.
		writer.WriteHeader(http.StatusOK)
		return
	}
	ctx := request.Context()
	connection := request.Header.Get("ce-connectionId")
	switch event {
	case "connected":
		err = s.connected(ctx, who, connection)
	case "disconnected":
		err = s.disconnected(ctx, who, connection)
	}
	if err != nil && !errors.Is(err, errNotFound) {
		s.log.Error("handling an event", "event", event, "user", request.Header.Get("ce-userId"), "error", err)
		writeError(writer, http.StatusInternalServerError, "couldn't handle the event")
		return
	}
	writer.WriteHeader(http.StatusOK)
}

func (s *server) connected(ctx context.Context, who scopedID, connection string) error {
	changed := false
	updated, err := s.store.update(ctx, who.sessionID, func(stored *session) bool {
		changed = false
		if stored.Status == statusEnded {
			return false
		}
		if who.isDaemon {
			if stored.Status == statusActive {
				return false
			}
			stored.Status = statusActive
			return true
		}
		member := stored.member(who.user)
		if member == nil || slices.Contains(member.Connections, connection) {
			return false
		}
		member.Connections = append(member.Connections, connection)
		member.Online = true
		if stored.HostUserID == who.user.String() {
			stored.HostAwaySince = nil
		}
		changed = true
		return true
	})
	if err == nil && changed {
		s.pushPresence(ctx, updated)
	}
	return err
}

func (s *server) disconnected(ctx context.Context, who scopedID, connection string) error {
	if who.isDaemon {
		// The daemon exits when the shell does, which ends the session.
		slog.Info("daemon disconnected, ending the session", "session", who.sessionID)
		return s.endSession(ctx, who.sessionID, endedShellExited)
	}
	left := false
	updated, err := s.store.update(ctx, who.sessionID, func(stored *session) bool {
		member := stored.member(who.user)
		left = false
		if member == nil || !slices.Contains(member.Connections, connection) {
			return false
		}
		member.Connections = slices.DeleteFunc(member.Connections, func(other string) bool { return other == connection })
		// Still connected from another tab: they haven't left.
		if len(member.Connections) > 0 {
			return true
		}
		member.Online = false
		left = true
		if stored.HostUserID == who.user.String() && stored.Status != statusEnded {
			now := s.now().UTC()
			stored.HostAwaySince = &now
			slog.Info("host away", "session", who.sessionID)
		}
		return true
	})
	if err != nil || !left {
		return err
	}
	s.pushPresence(ctx, updated)
	// The daemon takes control back if this user had it. It trusts User_Left only from the server.
	return s.realtime.sendToGroup(ctx, inGroup(who.sessionID), map[string]any{
		"version": protocolVersion, "type": typeUserLeft, "userId": who.user.scoped(who.sessionID),
	})
}
