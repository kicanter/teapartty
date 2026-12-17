package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"time"
)

// The control plane's HTTP API. Every route but the events takes a signed-in user (see principal.go).
//
//	POST   /api/v1/sessions             create a session and start its daemon (the caller is the host)
//	GET    /api/v1/sessions/{id}        a session's details, for its members
//	DELETE /api/v1/sessions/{id}        end a session, host only
//	POST   /api/v1/sessions/{id}/join   become a member (if invited, or link sharing is on) and get a connection URL
//	PUT    /api/v1/sessions/{id}/access who may join (invites, link sharing), host only (see access.go)
//	POST   /api/v1/sessions/{id}/hand   raise or lower your hand (see people.go)
//	POST   /api/v1/sessions/{id}/remove remove a member, host only
//	POST   /api/v1/events/{event}       Web PubSub's connected and disconnected events (see events.go)
type server struct {
	store           store
	realtime        realtime
	sandboxes       sandboxes
	events          eventAuth
	budget          eventAuth // Azure Monitor's budget alerts (see budget.go)
	webPubSubOrigin string    // the host Web PubSub's event requests say they come from
	log             *slog.Logger
	now             func() time.Time // time.Now, except in tests
}

// Concurrent sessions one user can host, so nobody can start containers without limit. MAX_HOSTED_SESSIONS raises it,
// e.g. for a load test (tests/load.ts --create).
var maxHostedSessions = 2

const (
	maxTitleLength = 100
	// A user's connection URL is only used to connect, which keeps working after the token expires.
	userTokenLifetime   = time.Hour
	daemonTokenLifetime = sessionLifetime + 10*time.Minute
	// A session whose daemon never connects is given up on after this long.
	startTimeout = 10 * time.Minute
)

func (s *server) routes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/sessions", s.signedIn(s.createSession))
	mux.HandleFunc("GET /api/v1/sessions", s.signedIn(s.listSessions))
	mux.HandleFunc("POST /api/v1/sessions/{id}/claim", s.signedIn(s.claimSession))
	mux.HandleFunc("GET /api/v1/status", s.signedIn(s.status))
	mux.HandleFunc("POST /api/v1/admin/resume", s.signedIn(s.resume))
	mux.HandleFunc("POST /api/v1/budget/alert", s.budgetAlert)
	mux.HandleFunc("GET /api/v1/sessions/{id}", s.signedIn(s.getSession))
	mux.HandleFunc("DELETE /api/v1/sessions/{id}", s.signedIn(s.deleteSession))
	mux.HandleFunc("POST /api/v1/sessions/{id}/join", s.signedIn(s.joinSession))
	mux.HandleFunc("PUT /api/v1/sessions/{id}/access", s.signedIn(s.setAccess))
	mux.HandleFunc("POST /api/v1/sessions/{id}/hand", s.signedIn(s.raiseHand))
	mux.HandleFunc("POST /api/v1/sessions/{id}/remove", s.signedIn(s.removeMember))
	mux.HandleFunc("OPTIONS /api/v1/events/{event}", s.eventsOptions)
	mux.HandleFunc("POST /api/v1/events/{event}", s.event)
	// The Functions host invokes the cleanup timer as a POST to the function's name.
	mux.HandleFunc("POST /cleanup", s.cleanupTimer)
	return mux
}

type signedInHandler func(writer http.ResponseWriter, request *http.Request, caller principal)

func (s *server) signedIn(handler signedInHandler) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		caller, err := principalFrom(request)
		if err != nil {
			writeError(writer, http.StatusUnauthorized, "sign in first")
			return
		}
		handler(writer, request, caller)
	}
}

func writeJSON(writer http.ResponseWriter, status int, body any) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)
	json.NewEncoder(writer).Encode(body)
}

func writeError(writer http.ResponseWriter, status int, message string) {
	writeJSON(writer, status, map[string]string{"error": message})
}

// What members see of a session. User ids are session-scoped, matching what the daemon sees.
type sessionView struct {
	ID         string       `json:"id"`
	Title      string       `json:"title"`
	Status     string       `json:"status"`
	HostUserID string       `json:"hostUserId"`
	You        string       `json:"you"`
	Members    []memberView `json:"members"`
	// When the session ends unless the host comes back.
	HostAwayEndsAt *time.Time `json:"hostAwayEndsAt,omitempty"`
	// Only for the host.
	LinkSharing *bool     `json:"linkSharing,omitempty"`
	Invited     *[]invite `json:"invited,omitempty"`
}

type memberView struct {
	UserID     string `json:"userId"`
	Name       string `json:"name"`
	Online     bool   `json:"online"`
	HandRaised bool   `json:"handRaised"`
}

func view(s *session, caller principal, now time.Time) sessionView {
	host, _ := parseUserID(s.HostUserID)
	result := sessionView{ID: s.ID, Title: s.Title, Status: s.Status, HostUserID: host.scoped(s.ID), You: caller.user.scoped(s.ID)}
	for _, m := range s.Members {
		user, _ := parseUserID(m.UserID)
		result.Members = append(result.Members, memberView{UserID: user.scoped(s.ID), Name: m.Name, Online: m.Online, HandRaised: m.HandRaised})
	}
	if s.HostAwaySince != nil {
		ends := s.HostAwaySince.Add(hostAwayGrace)
		result.HostAwayEndsAt = &ends
	}
	if s.HostUserID == caller.user.String() {
		invited := append([]invite{}, s.Invited...)
		result.LinkSharing, result.Invited = &s.LinkSharing, &invited
	}
	return result
}

func (s *server) createSession(writer http.ResponseWriter, request *http.Request, caller principal) {
	var body struct {
		Title   string `json:"title"`
		Prepare bool   `json:"prepare"` // start one ahead of time, for the lobby (see prepare.go)
		Image   string `json:"image"`   // see images.go, base if empty
	}
	if request.ContentLength != 0 {
		if err := json.NewDecoder(http.MaxBytesReader(writer, request.Body, 4096)).Decode(&body); err != nil {
			writeError(writer, http.StatusBadRequest, "body must be JSON like {\"title\": \"...\"}")
			return
		}
	}
	title := strings.TrimSpace(body.Title)
	if len(title) > maxTitleLength {
		writeError(writer, http.StatusBadRequest, "title is too long")
		return
	}
	image, ownImage, err := normalizeImage(body.Image)
	if err != nil {
		writeError(writer, http.StatusBadRequest, err.Error())
		return
	}
	ctx := request.Context()
	if s.refuseWhilePaused(writer, ctx) {
		return
	}
	if body.Prepare {
		s.prepareSession(writer, ctx, caller, image, ownImage)
		return
	}
	// Creating one outright (not claiming) means a prepared session, if any, isn't wanted: it runs another image, or
	// the lobby lost track of it.
	s.endPrepared(ctx, caller)
	hosted, err := s.store.countHostedBy(ctx, caller.user)
	if err != nil {
		s.fail(writer, "counting hosted sessions", err)
		return
	}
	if hosted >= maxHostedSessions {
		writeError(writer, http.StatusTooManyRequests, "you're already hosting the most sessions allowed; end one first")
		return
	}

	created, err := s.startSession(ctx, caller, title, false, image, ownImage)
	if err != nil {
		s.failStarting(writer, "starting a session", err)
		return
	}
	s.log.Info("session created", "session", created.ID, "host", caller.user.String())
	writeJSON(writer, http.StatusCreated, map[string]string{"id": created.ID, "title": created.Title, "url": "/s/" + created.ID})
}

// Records a new session and starts its daemon. If the daemon can't start, the session is ended again.
func (s *server) startSession(ctx context.Context, caller principal, title string, prepared bool, image string, ownImage bool) (*session, error) {
	now := s.now().UTC()
	created := &session{
		ID: newSessionID(), Title: title, HostUserID: caller.user.String(), Status: statusStarting,
		Members:   []member{{UserID: caller.user.String(), Name: caller.name, JoinedAt: now}},
		CreatedAt: now, TTL: int((sessionLifetime + endedRetention) / time.Second), Invited: []invite{},
		Prepared: prepared, Image: image,
	}
	if err := s.store.create(ctx, created); err != nil {
		return nil, err
	}
	daemonURL, err := s.realtime.clientURL(ctx, daemonUserID(created.ID), daemonRoles(created.ID), daemonTokenLifetime)
	if err == nil {
		err = s.sandboxes.start(ctx, sandboxConfig{webPubSubURL: daemonURL, sessionID: created.ID, hostUserID: caller.user.scoped(created.ID), hostName: promptName(caller.name),
			image: image, ownImage: ownImage})
	}
	if err != nil {
		s.store.update(context.WithoutCancel(ctx), created.ID, func(stored *session) bool { stored.end(); return true })
		return nil, err
	}
	return created, nil
}

// Reads the session, answering 404 if there's none (or the id isn't a session id).
func (s *server) readSession(writer http.ResponseWriter, request *http.Request) (*session, bool) {
	id := request.PathValue("id")
	if !validSessionID(id) {
		writeError(writer, http.StatusNotFound, "no such session")
		return nil, false
	}
	found, err := s.store.read(request.Context(), id)
	if errors.Is(err, errNotFound) {
		writeError(writer, http.StatusNotFound, "no such session")
		return nil, false
	}
	if err != nil {
		s.fail(writer, "reading a session", err)
		return nil, false
	}
	return found, true
}

func (s *server) getSession(writer http.ResponseWriter, request *http.Request, caller principal) {
	current, ok := s.readSession(writer, request)
	if !ok {
		return
	}
	if current.member(caller.user) == nil {
		writeError(writer, http.StatusForbidden, "join the session first")
		return
	}
	writeJSON(writer, http.StatusOK, view(current, caller, s.now()))
}

func (s *server) joinSession(writer http.ResponseWriter, request *http.Request, caller principal) {
	current, ok := s.readSession(writer, request)
	if !ok {
		return
	}
	if current.Status == statusEnded {
		writeError(writer, http.StatusGone, "the session has ended")
		return
	}
	// Not open to anyone until its host claims it from the lobby.
	if current.Prepared {
		writeError(writer, http.StatusNotFound, "no such session")
		return
	}
	if s.refuseWhilePaused(writer, request.Context()) {
		return
	}
	if !current.mayJoin(caller) {
		writeJSON(writer, http.StatusForbidden, map[string]string{
			"error": "you're not invited to this session. Ask the host to invite " + caller.name + ", or to turn on link sharing.",
		})
		return
	}
	ctx := request.Context()
	current, err := s.store.update(ctx, current.ID, func(stored *session) bool {
		if existing := stored.member(caller.user); existing != nil {
			if existing.Name == caller.name {
				return false
			}
			existing.Name = caller.name
			return true
		}
		stored.Members = append(stored.Members, member{UserID: caller.user.String(), Name: caller.name, JoinedAt: s.now().UTC()})
		return true
	})
	if err != nil {
		s.fail(writer, "joining a session", err)
		return
	}
	s.pushPresence(ctx, current)
	connectionURL, err := s.realtime.clientURL(ctx, caller.user.scoped(current.ID), userRoles(current.ID), userTokenLifetime)
	if err != nil {
		s.fail(writer, "minting a connection URL", err)
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"connectionUrl": connectionURL, "session": view(current, caller, s.now())})
}

// One of the caller's open sessions, for the lobby's list to rejoin from.
type sessionSummary struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	Status    string    `json:"status"`
	Host      bool      `json:"host"` // the caller hosts it
	CreatedAt time.Time `json:"createdAt"`
	Online    int       `json:"online"` // members connected now
}

// GET /api/v1/sessions: the sessions that haven't ended which the caller hosts or has joined (and wasn't removed
// from), newest first.
func (s *server) listSessions(writer http.ResponseWriter, request *http.Request, caller principal) {
	open, err := s.store.openFor(request.Context(), caller.user)
	if err != nil {
		s.fail(writer, "listing sessions", err)
		return
	}
	summaries := []sessionSummary{}
	for _, current := range open {
		if current.Prepared {
			continue
		}
		online := 0
		for _, member := range current.Members {
			if member.Online {
				online++
			}
		}
		summaries = append(summaries, sessionSummary{ID: current.ID, Title: current.Title, Status: current.Status,
			Host: current.HostUserID == caller.user.String(), CreatedAt: current.CreatedAt, Online: online})
	}
	sort.Slice(summaries, func(i, j int) bool { return summaries[i].CreatedAt.After(summaries[j].CreatedAt) })
	writeJSON(writer, http.StatusOK, summaries)
}

func (s *server) deleteSession(writer http.ResponseWriter, request *http.Request, caller principal) {
	current, ok := s.readSession(writer, request)
	if !ok {
		return
	}
	// Checked against the stored host, never anything the caller sends.
	if current.HostUserID != caller.user.String() {
		writeError(writer, http.StatusForbidden, "only the host can end the session")
		return
	}
	if err := s.endSession(request.Context(), current.ID, endedByHost); err != nil {
		s.fail(writer, "ending a session", err)
		return
	}
	s.log.Info("session ended by its host", "session", current.ID)
	writer.WriteHeader(http.StatusNoContent)
}

// Why a session ended, in the Session_Ended message (Session_End_Reason in src/libteapartty/lib.odin).
type endReason int

const (
	endedByHost       endReason = 1
	endedShellExited  endReason = 2
	endedLifetime     endReason = 3
	endedHostAway     endReason = 4
	endedNeverStarted endReason = 5
	endedOther        endReason = 6
	endedPaused       endReason = 7
)

const typeSessionEnded = 106

// Marks the session ended, tells everyone in it at once (before the slow part), then stops its daemon. If stopping
// fails, the cleanup timer stops it later: the session is already ended.
func (s *server) endSession(ctx context.Context, sessionID string, reason endReason) error {
	changed := false
	_, err := s.store.update(ctx, sessionID, func(stored *session) bool {
		if stored.Status == statusEnded {
			return false
		}
		stored.end()
		changed = true
		return true
	})
	if err != nil && !errors.Is(err, errNotFound) {
		return err
	}
	if changed {
		message := map[string]any{"version": protocolVersion, "type": typeSessionEnded, "reason": int(reason)}
		if pushErr := s.realtime.sendToGroup(ctx, outGroup(sessionID), message); pushErr != nil {
			s.log.Warn("announcing a session's end", "session", sessionID, "error", pushErr)
		}
	}
	if stopErr := s.sandboxes.stop(ctx, sessionID); stopErr != nil {
		return stopErr
	}
	return err
}

// Like fail, except that an image of the host's own that couldn't be had is their problem, not ours: 422, saying why.
func (s *server) failStarting(writer http.ResponseWriter, doing string, err error) {
	var importErr *imageImportError
	if errors.As(err, &importErr) {
		s.log.Info("importing an image", "image", importErr.image, "error", importErr.cause)
		writeError(writer, http.StatusUnprocessableEntity, importErr.Error())
		return
	}
	s.fail(writer, doing, err)
}

func (s *server) fail(writer http.ResponseWriter, doing string, err error) {
	s.log.Error(doing, "error", err)
	writeError(writer, http.StatusInternalServerError, "something went wrong "+doing)
}
