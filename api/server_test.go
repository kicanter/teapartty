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
	"os"
	"regexp"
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
	mutex  sync.Mutex
	sent   []sentMessage
	closed []string
}

// Messages sent to a group, ignoring presence pushes.
func (f *fakeRealtime) sentTo(group string, messageType float64) []sentMessage {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	var matching []sentMessage
	for _, sent := range f.sent {
		if sent.group == group && sent.message["type"] == messageType {
			matching = append(matching, sent)
		}
	}
	return matching
}

func (f *fakeRealtime) clientURL(ctx context.Context, userID string, roles []string, lifetime time.Duration) (string, error) {
	return "wss://example/client?user=" + userID + "&roles=" + strings.Join(roles, ","), nil
}

func (f *fakeRealtime) closeUserConnections(ctx context.Context, userID string) error {
	f.mutex.Lock()
	f.closed = append(f.closed, userID)
	f.mutex.Unlock()
	return nil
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
	server    *server
	clock     time.Time
	handler   http.Handler
	store     *memoryStore
	realtime  *fakeRealtime
	sandboxes *fakeSandboxes
}

func newTestAPI(t *testing.T, events eventAuth) *testAPI {
	api := &testAPI{t: t, store: newMemoryStore(), realtime: &fakeRealtime{}, sandboxes: &fakeSandboxes{finished: map[string]bool{}}}
	api.clock = time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	s := &server{store: api.store, realtime: api.realtime, sandboxes: api.sandboxes, events: events, budget: localEventAuth{},
		webPubSubOrigin: "teapartty.webpubsub.azure.com", log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		now: func() time.Time { return api.clock }}
	api.server = s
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
		request.Header.Set("x-ms-client-principal", principalHeader(provider, id, id+"-name"))
	}
	recorder := httptest.NewRecorder()
	api.handler.ServeHTTP(recorder, request)
	var decoded map[string]any
	json.Unmarshal(recorder.Body.Bytes(), &decoded)
	return recorder.Code, decoded
}

func (api *testAPI) event(name, userID string, headers map[string]string) int {
	return api.connectionEvent(name, userID, "connection-1", headers)
}

func (api *testAPI) connectionEvent(name, userID, connection string, headers map[string]string) int {
	request := httptest.NewRequest(http.MethodPost, "/api/v1/events/"+name, strings.NewReader(`{}`))
	request.Header.Set("ce-eventName", name)
	request.Header.Set("ce-userId", userID)
	request.Header.Set("ce-connectionId", connection)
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

	// A non-member can't read it, and isn't invited, so can't join until the host turns on link sharing.
	if status, _ := api.call("GET", "/api/v1/sessions/"+id, "aad/222", ""); status != http.StatusForbidden {
		t.Fatalf("non-member get: %d", status)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/join", "aad/222", ""); status != http.StatusForbidden {
		t.Fatalf("uninvited join: %d", status)
	}
	if status, _ := api.call("PUT", "/api/v1/sessions/"+id+"/access", "github/111", `{"linkSharing":true}`); status != http.StatusOK {
		t.Fatalf("turning on link sharing: %d", status)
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
	if left := api.realtime.sentTo("s:"+id+":in", typeUserLeft); len(left) != 1 || left[0].message["userId"] != id+"/aad/222" {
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
	// Everyone in it hears at once, and why.
	if ended := api.realtime.sentTo(outGroup(id), typeSessionEnded); len(ended) != 1 || ended[0].message["reason"] != float64(endedByHost) {
		t.Fatalf("session ended messages %+v", ended)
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
	api.server.cleanup(context.Background())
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

func TestInvitesAndLinkSharing(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	_, created := api.call("POST", "/api/v1/sessions", "github/1", "")
	id := created["id"].(string)
	access := "/api/v1/sessions/" + id + "/access"
	join := "/api/v1/sessions/" + id + "/join"

	// The test principal's name is "<id>-name".
	if status, _ := api.call("PUT", access, "github/2", `{"invited":[{"provider":"github","name":"x"}]}`); status != http.StatusForbidden {
		t.Fatalf("non-host changing access: %d", status)
	}
	for _, bad := range []string{`[{"provider":"myspace","name":"x"}]`, `[{"provider":"github","name":"has space"}]`, `[{"provider":"github","name":""}]`} {
		if status, body := api.call("PUT", access, "github/1", `{"invited":`+bad+`}`); status != http.StatusBadRequest {
			t.Fatalf("bad invite %s: %d %v", bad, status, body)
		}
	}
	status, body := api.call("PUT", access, "github/1",
		`{"invited":[{"provider":"github","name":"Harry"},{"provider":"github","name":"harry"},{"provider":"aad","name":"kieran@example.com"}]}`)
	if status != http.StatusOK || len(body["invited"].([]any)) != 2 || body["linkSharing"] != false {
		t.Fatalf("set invites: %d %v", status, body)
	}

	// An invite matches that provider's user with that name (case-insensitively), never another provider's.
	join2 := func(provider, name string) int {
		request := httptest.NewRequest("POST", join, nil)
		request.Header.Set("x-ms-client-principal", principalHeader(provider, strings.ToLower(name)+"-id", name))
		recorder := httptest.NewRecorder()
		api.handler.ServeHTTP(recorder, request)
		return recorder.Code
	}
	if code := join2("github", "HARRY"); code != http.StatusOK {
		t.Fatalf("invited github user: %d", code)
	}
	if code := join2("aad", "harry"); code != http.StatusForbidden {
		t.Fatalf("same name on another provider: %d", code)
	}
	if code := join2("aad", "kieran@example.com"); code != http.StatusOK {
		t.Fatalf("invited microsoft user: %d", code)
	}
	if code := join2("github", "stranger"); code != http.StatusForbidden {
		t.Fatalf("stranger: %d", code)
	}

	// Removing an invite doesn't remove a member, and link sharing lets anyone in.
	api.call("PUT", access, "github/1", `{"invited":[]}`)
	if code := join2("github", "harry"); code != http.StatusOK {
		t.Fatalf("existing member after uninvite: %d", code)
	}
	api.call("PUT", access, "github/1", `{"linkSharing":true}`)
	if code := join2("github", "stranger"); code != http.StatusOK {
		t.Fatalf("link sharing: %d", code)
	}
	// Only the host sees the access settings.
	if _, seen := api.call("GET", "/api/v1/sessions/"+id, "github/1", ""); seen["linkSharing"] != true {
		t.Fatalf("host view %v", seen)
	}
}

func TestTabsAndHostAway(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	_, created := api.call("POST", "/api/v1/sessions", "github/1", "")
	id := created["id"].(string)
	api.call("PUT", "/api/v1/sessions/"+id+"/access", "github/1", `{"linkSharing":true}`)
	api.call("POST", "/api/v1/sessions/"+id+"/join", "github/2", "")
	api.event("connected", id+"/daemon", nil)

	// A guest with two tabs: closing one isn't leaving, closing both is.
	guest := id + "/github/2"
	api.connectionEvent("connected", guest, "tab-1", nil)
	api.connectionEvent("connected", guest, "tab-2", nil)
	api.connectionEvent("disconnected", guest, "tab-1", nil)
	if left := api.realtime.sentTo("s:"+id+":in", typeUserLeft); len(left) != 0 {
		t.Fatalf("closing one of two tabs sent %v", left)
	}
	api.connectionEvent("disconnected", guest, "tab-2", nil)
	if left := api.realtime.sentTo("s:"+id+":in", typeUserLeft); len(left) != 1 {
		t.Fatalf("closing the last tab sent %v", left)
	}

	// The host leaving starts the grace period, and coming back ends it.
	hostID := id + "/github/1"
	api.connectionEvent("connected", hostID, "host-tab", nil)
	api.connectionEvent("disconnected", hostID, "host-tab", nil)
	if _, seen := api.call("GET", "/api/v1/sessions/"+id, "github/2", ""); seen["hostAwayEndsAt"] == nil {
		t.Fatalf("no host away time: %v", seen)
	}
	api.connectionEvent("connected", hostID, "host-tab-2", nil)
	api.clock = api.clock.Add(hostAwayGrace + time.Minute)
	api.server.cleanup(context.Background())
	if s, _ := api.store.read(context.Background(), id); s.Status == statusEnded || s.HostAwaySince != nil {
		t.Fatalf("a returning host's session ended or stayed away: %s", s.Status)
	}

	// Away longer than the grace period ends it.
	api.connectionEvent("disconnected", hostID, "host-tab-2", nil)
	api.clock = api.clock.Add(hostAwayGrace - time.Minute)
	api.server.cleanup(context.Background())
	if s, _ := api.store.read(context.Background(), id); s.Status == statusEnded {
		t.Fatalf("ended before the grace period")
	}
	api.clock = api.clock.Add(2 * time.Minute)
	api.server.cleanup(context.Background())
	if s, _ := api.store.read(context.Background(), id); s.Status != statusEnded {
		t.Fatalf("host away too long but status %s", s.Status)
	}
}

func TestPresenceHandsAndRemoval(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	_, created := api.call("POST", "/api/v1/sessions", "github/1", "")
	id := created["id"].(string)
	api.call("PUT", "/api/v1/sessions/"+id+"/access", "github/1", `{"linkSharing":true}`)
	api.call("POST", "/api/v1/sessions/"+id+"/join", "github/2", "")
	out := "s:" + id + ":out"

	// Joining and connecting push the member list to the session.
	api.connectionEvent("connected", id+"/github/2", "tab", nil)
	pushes := api.realtime.sentTo(out, typePresence)
	if len(pushes) < 2 {
		t.Fatalf("presence pushes: %v", pushes)
	}
	last := pushes[len(pushes)-1].message["users"].([]any)
	if len(last) != 2 || !last[1].(map[string]any)["online"].(bool) {
		t.Fatalf("presence after connecting: %v", last)
	}

	// Raising a hand shows up in the next push. Non-members can't.
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/hand", "github/2", `{"raised":true}`); status != http.StatusOK {
		t.Fatalf("raise hand: %d", status)
	}
	pushes = api.realtime.sentTo(out, typePresence)
	if !pushes[len(pushes)-1].message["users"].([]any)[1].(map[string]any)["handRaised"].(bool) {
		t.Fatalf("hand not raised in presence")
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/hand", "github/9", `{"raised":true}`); status != http.StatusForbidden {
		t.Fatalf("non-member hand: %d", status)
	}

	// Only the host removes, and not themselves. The removed member is disconnected and can't rejoin through link
	// sharing, but an explicit invite lets them back in.
	remove := `{"userId":"` + id + `/github/2"}`
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/remove", "github/2", remove); status != http.StatusForbidden {
		t.Fatalf("non-host remove: %d", status)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/remove", "github/1", `{"userId":"`+id+`/github/1"}`); status != http.StatusBadRequest {
		t.Fatalf("host removing themselves: %d", status)
	}
	if status, body := api.call("POST", "/api/v1/sessions/"+id+"/remove", "github/1", remove); status != http.StatusOK || len(body["members"].([]any)) != 1 {
		t.Fatalf("remove: %d %v", status, body)
	}
	if len(api.realtime.closed) != 1 || api.realtime.closed[0] != id+"/github/2" {
		t.Fatalf("connections not closed: %v", api.realtime.closed)
	}
	if left := api.realtime.sentTo("s:"+id+":in", typeUserLeft); len(left) != 1 || left[0].message["userId"] != id+"/github/2" {
		t.Fatalf("daemon not told the removed member left: %v", left)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/join", "github/2", ""); status != http.StatusForbidden {
		t.Fatalf("removed member rejoining with link sharing: %d", status)
	}
	api.call("PUT", "/api/v1/sessions/"+id+"/access", "github/1", `{"linkSharing":true,"invited":[{"provider":"github","name":"2-name"}]}`)
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/join", "github/2", ""); status != http.StatusOK {
		t.Fatalf("re-invited member: %d", status)
	}
}

// The Functions host only passes the HTTP methods its trigger lists to our handler, and answers the rest with a 404
// itself (local runs don't go through it), so every method a route uses has to be listed.
func TestFunctionTriggerAcceptsEveryRouteMethod(t *testing.T) {
	trigger, err := os.ReadFile("functions/http/function.json")
	if err != nil {
		t.Fatal(err)
	}
	var function struct {
		Bindings []struct {
			Type    string   `json:"type"`
			Methods []string `json:"methods"`
		} `json:"bindings"`
	}
	if err := json.Unmarshal(trigger, &function); err != nil {
		t.Fatal(err)
	}
	accepted := map[string]bool{}
	for _, binding := range function.Bindings {
		if binding.Type == "httpTrigger" {
			for _, method := range binding.Methods {
				accepted[strings.ToUpper(method)] = true
			}
		}
	}
	source, err := os.ReadFile("server.go")
	if err != nil {
		t.Fatal(err)
	}
	routes := regexp.MustCompile(`HandleFunc\("([A-Z]+) /api/`).FindAllStringSubmatch(string(source), -1)
	if len(routes) == 0 {
		t.Fatal("found no routes in server.go")
	}
	for _, route := range routes {
		if !accepted[route[1]] {
			t.Errorf("a route uses %s, which functions/http/function.json doesn't list", route[1])
		}
	}
}

func TestPromptName(t *testing.T) {
	for name, want := range map[string]string{
		"kieran":                "kieran",
		"Kieran.Canter@gt.edu":  "kieran.canter",
		"Harry Potter":          "harrypotter",
		"%F{red}x":              "fredx",
		"":                      "host",
		"!!!":                   "host",
		strings.Repeat("a", 40): strings.Repeat("a", 32),
	} {
		if got := promptName(name); got != want {
			t.Errorf("promptName(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestListOpenSessions(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	list := func(user string) []map[string]any {
		request := httptest.NewRequest("GET", "/api/v1/sessions", nil)
		provider, id, _ := strings.Cut(user, "/")
		request.Header.Set("x-ms-client-principal", principalHeader(provider, id, id+"-name"))
		recorder := httptest.NewRecorder()
		api.handler.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Fatalf("list for %s: %d %s", user, recorder.Code, recorder.Body.String())
		}
		var sessions []map[string]any
		if err := json.Unmarshal(recorder.Body.Bytes(), &sessions); err != nil {
			t.Fatal(err)
		}
		return sessions
	}
	_, first := api.call("POST", "/api/v1/sessions", "github/1", `{"title":"first"}`)
	api.clock = api.clock.Add(time.Minute)
	_, second := api.call("POST", "/api/v1/sessions", "github/1", `{"title":"second"}`)
	firstID, secondID := first["id"].(string), second["id"].(string)
	api.call("PUT", "/api/v1/sessions/"+firstID+"/access", "github/1", `{"linkSharing":true,"invited":[]}`)
	api.call("POST", "/api/v1/sessions/"+firstID+"/join", "github/2", "")

	// The host sees both, newest first. A member sees the one they joined, as a member. Anyone else, none.
	if hosted := list("github/1"); len(hosted) != 2 || hosted[0]["id"] != secondID || hosted[0]["host"] != true || hosted[1]["title"] != "first" {
		t.Fatalf("host's list %v", hosted)
	}
	if joined := list("github/2"); len(joined) != 1 || joined[0]["id"] != firstID || joined[0]["host"] != false {
		t.Fatalf("member's list %v", joined)
	}
	if others := list("github/3"); len(others) != 0 {
		t.Fatalf("outsider's list %v", others)
	}
	// Ended sessions drop off.
	api.call("DELETE", "/api/v1/sessions/"+secondID, "github/1", "")
	if hosted := list("github/1"); len(hosted) != 1 || hosted[0]["id"] != firstID {
		t.Fatalf("host's list after ending one %v", hosted)
	}
}

func TestPrepareAndClaim(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	status, prepared := api.call("POST", "/api/v1/sessions", "github/1", `{"prepare":true}`)
	if status != http.StatusCreated {
		t.Fatalf("prepare: %d %v", status, prepared)
	}
	id := prepared["id"].(string)
	if len(api.sandboxes.started) != 1 {
		t.Fatalf("prepared session's daemon not started: %v", api.sandboxes.started)
	}
	// Preparing again (the lobby reloaded) gives the same one, nothing new starts.
	if status, again := api.call("POST", "/api/v1/sessions", "github/1", `{"prepare":true}`); status != http.StatusOK || again["id"] != id || len(api.sandboxes.started) != 1 {
		t.Fatalf("prepare again: %d %v", status, again)
	}
	// Nobody can join it, it isn't listed, and only its host can claim it.
	api.call("PUT", "/api/v1/sessions/"+id+"/access", "github/1", `{"linkSharing":true,"invited":[]}`)
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/join", "github/2", ""); status != http.StatusNotFound {
		t.Fatalf("join a prepared session: %d", status)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/claim", "github/2", `{"title":"mine"}`); status != http.StatusConflict {
		t.Fatalf("someone else claiming: %d", status)
	}
	api.clock = api.clock.Add(time.Minute)
	status, claimed := api.call("POST", "/api/v1/sessions/"+id+"/claim", "github/1", `{"title":"pairing"}`)
	if status != http.StatusOK || claimed["url"] != "/s/"+id || claimed["title"] != "pairing" {
		t.Fatalf("claim: %d %v", status, claimed)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/claim", "github/1", ""); status != http.StatusConflict {
		t.Fatalf("claim twice: %d", status)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+id+"/join", "github/2", ""); status != http.StatusOK {
		t.Fatalf("join once claimed: %d", status)
	}
	// One that's never claimed is ended after preparedTimeout.
	_, unclaimed := api.call("POST", "/api/v1/sessions", "github/3", `{"prepare":true}`)
	api.clock = api.clock.Add(preparedTimeout + time.Minute)
	api.server.cleanup(context.Background())
	if stored, _ := api.store.read(context.Background(), unclaimed["id"].(string)); stored.Status != statusEnded {
		t.Fatalf("unclaimed prepared session %v", stored.Status)
	}
	if stored, _ := api.store.read(context.Background(), id); stored.Status == statusEnded {
		t.Fatal("the claimed session was ended")
	}
}

func TestImages(t *testing.T) {
	for input, want := range map[string]string{
		"":                      "base",
		"python":                "python",
		"python:3.13":           "docker.io/library/python:3.13",
		"alpine":                "docker.io/library/alpine:latest",
		"ghcr.io/owner/tools:1": "ghcr.io/owner/tools:1",
		"owner/image":           "docker.io/owner/image:latest",
		"mcr.microsoft.com/a/b": "mcr.microsoft.com/a/b:latest",
		"alpine@sha256:" + strings.Repeat("ab", 32): "docker.io/library/alpine@sha256:" + strings.Repeat("ab", 32),
	} {
		if got, _, err := normalizeImage(input); err != nil || got != want {
			t.Errorf("normalizeImage(%q) = %q, %v, want %q", input, got, err, want)
		}
	}
	for _, input := range []string{"Python", "localhost:5000/image", "a b", "image:", "../etc", "-rf", "x;y"} {
		if got, _, err := normalizeImage(input); err == nil {
			t.Errorf("normalizeImage(%q) = %q, want an error", input, got)
		}
	}
	reference, _ := parseImageReference("ghcr.io/owner/tools@sha256:" + strings.Repeat("cd", 32))
	if reference.importedAs() != "byo/ghcr.io/owner/tools:sha256-"+strings.Repeat("cd", 32) {
		t.Errorf("imported as %q", reference.importedAs())
	}

	api := newTestAPI(t, localEventAuth{})
	if status, _ := api.call("POST", "/api/v1/sessions", "github/1", `{"image":"Not An Image"}`); status != http.StatusBadRequest {
		t.Fatalf("bad image: %d", status)
	}
	status, created := api.call("POST", "/api/v1/sessions", "github/1", `{"image":"python:3.13"}`)
	if status != http.StatusCreated {
		t.Fatalf("create with an image: %d %v", status, created)
	}
	if started := api.sandboxes.started[0]; started.image != "docker.io/library/python:3.13" || !started.ownImage {
		t.Fatalf("daemon config %+v", started)
	}
	// The lobby prepares the last image picked. Picking another ends that one and prepares another, and claiming needs
	// the image it was prepared with.
	_, prepared := api.call("POST", "/api/v1/sessions", "github/2", `{"prepare":true,"image":"go"}`)
	_, again := api.call("POST", "/api/v1/sessions", "github/2", `{"prepare":true,"image":"rust"}`)
	if again["id"] == prepared["id"] || len(api.sandboxes.started) != 3 || api.sandboxes.started[2].image != "rust" {
		t.Fatalf("prepare another image: %v %v %+v", prepared, again, api.sandboxes.started)
	}
	if stored, _ := api.store.read(context.Background(), prepared["id"].(string)); stored.Status != statusEnded {
		t.Fatalf("the go session wasn't ended: %v", stored.Status)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+again["id"].(string)+"/claim", "github/2", `{"image":"go"}`); status != http.StatusConflict {
		t.Fatalf("claim with another image: %d", status)
	}
	if status, _ := api.call("POST", "/api/v1/sessions/"+again["id"].(string)+"/claim", "github/2", `{"image":"rust"}`); status != http.StatusOK {
		t.Fatalf("claim: %d", status)
	}
	// Creating one outright ends a prepared one, which isn't wanted anymore.
	_, unwanted := api.call("POST", "/api/v1/sessions", "github/3", `{"prepare":true,"image":"go"}`)
	api.call("POST", "/api/v1/sessions", "github/3", `{"image":"zig"}`)
	if stored, _ := api.store.read(context.Background(), unwanted["id"].(string)); stored.Status != statusEnded {
		t.Fatalf("the prepared session wasn't ended: %v", stored.Status)
	}
}

func TestBudgetPause(t *testing.T) {
	api := newTestAPI(t, localEventAuth{})
	_, created := api.call("POST", "/api/v1/sessions", "github/1", "")
	id := created["id"].(string)
	admin := func(method, path string) int {
		request := httptest.NewRequest(method, path, nil)
		encoded, _ := json.Marshal(clientPrincipal{IdentityProvider: "github", UserID: "9", UserDetails: "boss", UserRoles: []string{"authenticated", "admin"}})
		request.Header.Set("x-ms-client-principal", base64.StdEncoding.EncodeToString(encoded))
		recorder := httptest.NewRecorder()
		api.handler.ServeHTTP(recorder, request)
		return recorder.Code
	}

	request := httptest.NewRequest("POST", "/api/v1/budget/alert", strings.NewReader(`{"schemaId":"azureMonitorCommonAlertSchema"}`))
	recorder := httptest.NewRecorder()
	api.handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("budget alert: %d %s", recorder.Code, recorder.Body.String())
	}
	// Every open session ends, and everyone in it hears why.
	if stored, _ := api.store.read(context.Background(), id); stored.Status != statusEnded {
		t.Fatalf("session after the pause: %v", stored.Status)
	}
	if ended := api.realtime.sentTo(outGroup(id), typeSessionEnded); len(ended) != 1 || ended[0].message["reason"] != float64(endedPaused) {
		t.Fatalf("session ended messages %+v", ended)
	}
	// New sessions are refused, the status says so, and only an admin can resume.
	if status, body := api.call("POST", "/api/v1/sessions", "github/1", ""); status != http.StatusServiceUnavailable || !strings.Contains(body["error"].(string), "budget") {
		t.Fatalf("create while paused: %d %v", status, body)
	}
	if _, status := api.call("GET", "/api/v1/status", "github/1", ""); status["paused"] != true || status["admin"] != false {
		t.Fatalf("status while paused: %v", status)
	}
	if status, _ := api.call("POST", "/api/v1/admin/resume", "github/1", ""); status != http.StatusForbidden {
		t.Fatalf("non-admin resume: %d", status)
	}
	if code := admin("POST", "/api/v1/admin/resume"); code != http.StatusNoContent {
		t.Fatalf("admin resume: %d", code)
	}
	if status, _ := api.call("POST", "/api/v1/sessions", "github/1", ""); status != http.StatusCreated {
		t.Fatalf("create after resuming: %d", status)
	}
}

func TestEntraWebhookAuth(t *testing.T) {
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
	auth := &entraWebhookAuth{tenantID: "tenant", audiences: budgetAudiences("budget-app"), keys: keys}
	good := jwt.MapClaims{"iss": "https://sts.windows.net/tenant/", "aud": "api://budget-app", "appid": azureMonitorWebhook,
		"roles": []string{secureWebhookRole}, "exp": time.Now().Add(time.Hour).Unix()}
	with := func(name string, value any) jwt.MapClaims {
		changed := jwt.MapClaims{}
		for k, v := range good {
			changed[k] = v
		}
		changed[name] = value
		return changed
	}
	check := func(claims jwt.MapClaims) error {
		token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
		token.Header["kid"] = "test-key"
		signed, _ := token.SignedString(key)
		request := httptest.NewRequest("POST", "/api/v1/budget/alert", nil)
		request.Header.Set("Authorization", "Bearer "+signed)
		return auth.verify(request)
	}
	if err := check(good); err != nil {
		t.Fatalf("a good token: %v", err)
	}
	if err := check(with("aud", "budget-app")); err != nil {
		t.Fatalf("addressed to the client id: %v", err)
	}
	for name, claims := range map[string]jwt.MapClaims{
		"wrong audience": with("aud", "someone-else"),
		"wrong issuer":   with("iss", "https://sts.windows.net/other/"),
		"not Monitor":    with("appid", "some-other-app"),
		"no role":        with("roles", []string{"Reader"}),
	} {
		if err := check(claims); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if err := (&entraWebhookAuth{tenantID: "tenant", keys: keys}).verify(httptest.NewRequest("POST", "/", nil)); err == nil {
		t.Error("accepted with no audience configured")
	}
}
