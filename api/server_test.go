package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

type sentMessage struct {
	group   string
	message map[string]any
}

type fakeRealtime struct {
	mutex sync.Mutex
	sent  []sentMessage
}

func (f *fakeRealtime) clientURL(ctx context.Context, userID string, roles []string, lifetime time.Duration) (string, error) {
	return "wss://example/client?user=" + userID + "&roles=" + strings.Join(roles, ","), nil
}

func (f *fakeRealtime) sendToGroup(ctx context.Context, group string, message any) error {
	encoded, _ := json.Marshal(message)
	var decoded map[string]any
	json.Unmarshal(encoded, &decoded)
	f.mutex.Lock()
	f.sent = append(f.sent, sentMessage{group: group, message: decoded})
	f.mutex.Unlock()
	return nil
}

type fakeSandboxes struct {
	mutex    sync.Mutex
	started  []sandboxConfig
	stopped  []string
	finished map[string]bool
}

func (f *fakeSandboxes) start(ctx context.Context, config sandboxConfig) error {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	f.started = append(f.started, config)
	return nil
}

func (f *fakeSandboxes) stop(ctx context.Context, sessionID string) error {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	f.stopped = append(f.stopped, sessionID)
	return nil
}

func (f *fakeSandboxes) list(ctx context.Context) ([]sandboxInfo, error) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	var infos []sandboxInfo
	for _, config := range f.started {
		infos = append(infos, sandboxInfo{sessionID: config.sessionID, finished: f.finished[config.sessionID]})
	}
	return infos, nil
}

type testAPI struct {
	t         *testing.T
	handler   http.Handler
	store     *memoryStore
	realtime  *fakeRealtime
	sandboxes *fakeSandboxes
}

func newTestAPI(t *testing.T, events eventAuth) *testAPI {
	api := &testAPI{t: t, store: newMemoryStore(), realtime: &fakeRealtime{}, sandboxes: &fakeSandboxes{finished: map[string]bool{}}}
	s := &server{store: api.store, realtime: api.realtime, sandboxes: api.sandboxes, events: events,
		webPubSubOrigin: "teapartty.webpubsub.azure.com", log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	api.handler = s.routes()
	return api
}

// The header Static Web Apps adds for a signed-in user.
func principalHeader(provider, id, name string) string {
	encoded, _ := json.Marshal(clientPrincipal{IdentityProvider: provider, UserID: id, UserDetails: name})
	return base64.StdEncoding.EncodeToString(encoded)
}

func (api *testAPI) call(method, path, user string, body string) (int, map[string]any) {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	if user != "" {
		provider, id, _ := strings.Cut(user, "/")
		request.Header.Set("x-ms-client-principal", principalHeader(provider, id, id+" name"))
	}
	recorder := httptest.NewRecorder()
	api.handler.ServeHTTP(recorder, request)
	var decoded map[string]any
	json.Unmarshal(recorder.Body.Bytes(), &decoded)
	return recorder.Code, decoded
}

func (api *testAPI) event(name, userID string, headers map[string]string) int {
	request := httptest.NewRequest(http.MethodPost, "/api/v1/events/"+name, strings.NewReader(`{}`))
	request.Header.Set("ce-eventName", name)
	request.Header.Set("ce-userId", userID)
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	recorder := httptest.NewRecorder()
	api.handler.ServeHTTP(recorder, request)
	return recorder.Code
}

func TestSessionLifecycle(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})

	if status, _ := api.call("POST", "/api/v1/sessions", "", `{}`); status != http.StatusUnauthorized {
		t.Fatalf("create without sign-in: %d", status)
	}
	status, created := api.call("POST", "/api/v1/sessions", "github/111", `{"title":"pairing"}`)
	if status != http.StatusCreated {
		t.Fatalf("create: %d %v", status, created)
	}
	id := created["id"].(string)
	if !validSessionID(id) || created["url"] != "/s/"+id {
		t.Fatalf("create returned %v", created)
	}
	if len(api.sandboxes.started) != 1 {
		t.Fatalf("no daemon started")
	}
	started := api.sandboxes.started[0]
	if started.hostUserID != id+"/github/111" || !strings.Contains(started.webPubSubURL, "user="+id+"/daemon") ||
		!strings.Contains(started.webPubSubURL, "webpubsub.joinLeaveGroup.s:"+id+":in") {
		t.Fatalf("daemon config %+v", started)
	}

	// A non-member can't read it, but can join, which returns their session-scoped id and URL.
	if status, _ := api.call("GET", "/api/v1/sessions/"+id, "aad/222", ""); status != http.StatusForbidden {
		t.Fatalf("non-member get: %d", status)
	}
	status, joined := api.call("POST", "/api/v1/sessions/"+id+"/join", "aad/222", "")
	if status != http.StatusOK {
		t.Fatalf("join: %d %v", status, joined)
	}
	view := joined["session"].(map[string]any)
	if view["you"] != id+"/aad/222" || view["hostUserId"] != id+"/github/111" || len(view["members"].([]any)) != 2 {
		t.Fatalf("join view %v", view)
	}
	url := joined["connectionUrl"].(string)
	if !strings.Contains(url, "user="+id+"/aad/222") || !strings.Contains(url, "webpubsub.sendToGroup.s:"+id+":in") ||
		strings.Contains(url, "sendToGroup.s:"+id+":out") {
		t.Fatalf("member connection URL %s", url)
	}
	// Joining again doesn't add them twice.
	api.call("POST", "/api/v1/sessions/"+id+"/join", "aad/222", "")
	if _, again := api.call("GET", "/api/v1/sessions/"+id, "aad/222", ""); len(again["members"].([]any)) != 2 {
		t.Fatalf("members after a second join: %v", again["members"])
	}

	// Connection events: the daemon makes it active, members go online and offline, and leaving tells the daemon.
	if code := api.event("connected", id+"/daemon", nil); code != http.StatusOK {
		t.Fatalf("connected event: %d", code)
	}
	api.event("connected", id+"/aad/222", nil)
	_, current := api.call("GET", "/api/v1/sessions/"+id, "github/111", "")
	if current["status"] != statusActive || !current["members"].([]any)[1].(map[string]any)["online"].(bool) {
		t.Fatalf("after connected: %v", current)
	}
	api.event("disconnected", id+"/aad/222", nil)
	if len(api.realtime.sent) != 1 || api.realtime.sent[0].group != "s:"+id+":in" ||
		api.realtime.sent[0].message["type"] != float64(typeUserLeft) || api.realtime.sent[0].message["userId"] != id+"/aad/222" {
		t.Fatalf("user left message %+v", api.realtime.sent)
	}

	// Only the host can end it, and then nobody can join.
	if status, _ := api.call("DELETE", "/api/v1/sessions/"+id, "aad/222", ""); status != http.StatusForbidden {
		t.Fatalf("non-host delete: %d", status)
	}
	if status, _ := api.call("DELETE", "/api/v1/sessions/"+id, "github/111", ""); status != http.StatusNoContent {
		t.Fatalf("host delete: %d", status)
	}
	if len(api.sandboxes.stopped) != 1 || api.sandboxes.stopped[0] != id {
		t.Fatalf("daemon not stopped: %v", api.sandboxes.stopped)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/join", "aad/333", ""); status != http.StatusGone {
		t.Fatalf("join after end: %d", status)
	}
}

func TestHostingLimitAndBadInput(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	for range maxHostedSessions {
		if status, _ := api.call("POST", "/api/v1/sessions", "github/1", ""); status != http.StatusCreated {
			t.Fatalf("create: %d", status)
		}
	}
	if status, _ := api.call("POST", "/api/v1/sessions", "github/1", ""); status != http.StatusTooManyRequests {
		t.Fatalf("over the limit: %d", status)
	}
	if status, _ := api.call("POST", "/api/v1/sessions", "github/2", `{"title":"`+strings.Repeat("x", 101)+`"}`); status != http.StatusBadRequest {
		t.Fatalf("long title: %d", status)
	}
	for _, path := range []string{"/api/v1/sessions/NOT-AN-ID/join", "/api/v1/sessions/aaaaaaaaaaaaaaaa/join"} {
		if status, _ := api.call("POST", path, "github/2", ""); status != http.StatusNotFound {
			t.Fatalf("%s: %d", path, status)
		}
	}
}

func TestDaemonDisconnectAndCleanupEndSessions(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	_, first := api.call("POST", "/api/v1/sessions", "github/1", "")
	_, second := api.call("POST", "/api/v1/sessions", "github/2", "")
	firstID, secondID := first["id"].(string), second["id"].(string)

	// The daemon leaving (its shell exited) ends the session.
	api.event("disconnected", firstID+"/daemon", nil)
	if s, _ := api.store.read(context.Background(), firstID); s.Status != statusEnded {
		t.Fatalf("status after daemon disconnect: %s", s.Status)
	}

	// Cleanup ends a session whose daemon finished without disconnecting cleanly.
	api.sandboxes.finished[secondID] = true
	s := &server{store: api.store, realtime: api.realtime, sandboxes: api.sandboxes, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	s.cleanup(context.Background())
	if current, _ := api.store.read(context.Background(), secondID); current.Status != statusEnded {
		t.Fatalf("status after cleanup: %s", current.Status)
	}
}

func TestScopedIDs(t *testing.T) {
	id := newSessionID()
	if !validSessionID(id) {
		t.Fatalf("invalid generated id %q", id)
	}
	cases := map[string]bool{
		id + "/github/123": true, id + "/daemon": true, id + "/aad/7c9e6679-7425-40de-944b-e07fc1f90ae7": true,
		"short/github/1": false, id + "/github": false, id + "/github/1/2": false, "sh:" + id: false,
	}
	for text, valid := range cases {
		if _, err := parseScopedID(text); (err == nil) != valid {
			t.Errorf("parseScopedID(%q) valid=%v", text, err == nil)
		}
	}
}

// Entra tokens signed by a test key, served from a fake key set.
func TestEntraEventAuth(t *testing.T) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	keySet := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		json.NewEncoder(writer).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "kid": "test-key",
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	defer keySet.Close()
	keys := newEntraKeys("tenant", keySet.Client())
	keys.url = keySet.URL
	auth := &entraEventAuth{tenantID: "tenant", audience: "events-audience", callerObjectID: "wps-object-id", keys: keys}
	api := newTestAPI(t, auth)
	_, created := api.call("POST", "/api/v1/sessions", "github/1", "")
	id := created["id"].(string)

	sign := func(claims jwt.MapClaims, signer *rsa.PrivateKey) map[string]string {
		token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
		token.Header["kid"] = "test-key"
		signed, _ := token.SignedString(signer)
		return map[string]string{"Authorization": "Bearer " + signed}
	}
	good := jwt.MapClaims{"iss": "https://sts.windows.net/tenant/", "aud": "events-audience", "oid": "wps-object-id",
		"exp": time.Now().Add(time.Hour).Unix()}
	with := func(name string, value any) jwt.MapClaims {
		changed := jwt.MapClaims{}
		for k, v := range good {
			changed[k] = v
		}
		changed[name] = value
		return changed
	}
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	rejected := map[string]map[string]string{
		"no token":       nil,
		"wrong signer":   sign(good, other),
		"wrong audience": sign(with("aud", "someone-else"), key),
		"wrong issuer":   sign(with("iss", "https://sts.windows.net/other-tenant/"), key),
		"wrong caller":   sign(with("oid", "another-identity"), key),
		"expired":        sign(with("exp", time.Now().Add(-time.Hour).Unix()), key),
	}
	for name, headers := range rejected {
		if code := api.event("disconnected", id+"/daemon", headers); code != http.StatusUnauthorized {
			t.Errorf("%s: %d", name, code)
		}
	}
	if s, _ := api.store.read(context.Background(), id); s.Status == statusEnded {
		t.Fatalf("a rejected event ended the session")
	}
	if code := api.event("disconnected", id+"/daemon", sign(good, key)); code != http.StatusOK {
		t.Fatalf("valid token: %d", code)
	}
	if s, _ := api.store.read(context.Background(), id); s.Status != statusEnded {
		t.Fatalf("a valid event didn't end the session")
	}
}

func TestEventsAbuseProtection(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	for origin, want := range map[string]int{"teapartty.webpubsub.azure.com": http.StatusOK, "evil.example": http.StatusForbidden} {
		request := httptest.NewRequest(http.MethodOptions, "/api/v1/events/disconnected", nil)
		request.Header.Set("WebHook-Request-Origin", origin)
		recorder := httptest.NewRecorder()
		api.handler.ServeHTTP(recorder, request)
		if recorder.Code != want || (want == http.StatusOK) != (recorder.Header().Get("WebHook-Allowed-Origin") == origin) {
			t.Errorf("origin %s: %d %q", origin, recorder.Code, recorder.Header().Get("WebHook-Allowed-Origin"))
		}
	}
}
