package main

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"
)

// Presence: who's in the session, who's online, whose hand is up, and whether the host is away. The control plane
// pushes it to the session's out group as a server message whenever it changes, so pages don't have to poll.
type presenceUser struct {
	UserID     string `json:"userId"` // session-scoped
	Name       string `json:"name"`
	Online     bool   `json:"online"`
	HandRaised bool   `json:"handRaised"`
}

// From src/libteapartty/lib.odin.
const typePresence = 103

func presenceMessage(s *session, now time.Time) map[string]any {
	users := []presenceUser{}
	for _, m := range s.Members {
		user, _ := parseUserID(m.UserID)
		users = append(users, presenceUser{UserID: user.scoped(s.ID), Name: m.Name, Online: m.Online, HandRaised: m.HandRaised})
	}
	message := map[string]any{"version": protocolVersion, "type": typePresence, "users": users}
	if s.HostAwaySince != nil {
		message["hostAwayEndsAt"] = s.HostAwaySince.Add(hostAwayGrace)
	}
	return message
}

// Best effort: a page that misses one still catches up from its next refresh.
func (s *server) pushPresence(ctx context.Context, current *session) {
	if current == nil || current.Status == statusEnded {
		return
	}
	if err := s.realtime.sendToGroup(ctx, outGroup(current.ID), presenceMessage(current, s.now())); err != nil {
		s.log.Warn("pushing presence", "session", current.ID, "error", err)
	}
}

// POST /api/v1/sessions/{id}/hand {"raised": true}: a member asks the host for control, or stops asking.
func (s *server) raiseHand(writer http.ResponseWriter, request *http.Request, caller principal) {
	current, ok := s.readSession(writer, request)
	if !ok {
		return
	}
	var body struct {
		Raised bool `json:"raised"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(writer, request.Body, 1024)).Decode(&body); err != nil {
		writeError(writer, http.StatusBadRequest, `body must be JSON like {"raised": true}`)
		return
	}
	if current.member(caller.user) == nil {
		writeError(writer, http.StatusForbidden, "join the session first")
		return
	}
	updated, err := s.store.update(request.Context(), current.ID, func(stored *session) bool {
		member := stored.member(caller.user)
		if member == nil || member.HandRaised == body.Raised {
			return false
		}
		member.HandRaised = body.Raised
		return true
	})
	if err != nil {
		s.fail(writer, "raising a hand", err)
		return
	}
	s.pushPresence(request.Context(), updated)
	// The session as the caller now sees it, so their page shows the change without waiting for the push.
	writeJSON(writer, http.StatusOK, view(updated, caller, s.now()))
}

// POST /api/v1/sessions/{id}/remove {"userId": "<session-scoped id>"}, host only: removes a member, closes their
// connections, and keeps them from rejoining unless the host invites them again. If they had control, their
// disconnect hands it back to the host.
func (s *server) removeMember(writer http.ResponseWriter, request *http.Request, caller principal) {
	current, ok := s.readSession(writer, request)
	if !ok {
		return
	}
	if current.HostUserID != caller.user.String() {
		writeError(writer, http.StatusForbidden, "only the host can remove people")
		return
	}
	var body struct {
		UserID string `json:"userId"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(writer, request.Body, 1024)).Decode(&body); err != nil {
		writeError(writer, http.StatusBadRequest, `body must be JSON like {"userId": "<id>"}`)
		return
	}
	who, err := parseScopedID(body.UserID)
	if err != nil || who.isDaemon || who.sessionID != current.ID {
		writeError(writer, http.StatusBadRequest, "not a member of this session")
		return
	}
	if who.user == caller.user {
		writeError(writer, http.StatusBadRequest, "the host can't remove themselves (end the session instead)")
		return
	}
	updated, err := s.store.update(request.Context(), current.ID, func(stored *session) bool {
		index := slices.IndexFunc(stored.Members, func(m member) bool { return m.UserID == who.user.String() })
		if index < 0 {
			return false
		}
		removed := invite{Provider: who.user.provider, Name: strings.ToLower(stored.Members[index].Name)}
		stored.Members = slices.Delete(stored.Members, index, index+1)
		stored.Invited = slices.DeleteFunc(stored.Invited, func(i invite) bool { return i == removed })
		if !containsInvite(stored.Removed, removed) {
			stored.Removed = append(stored.Removed, removed)
		}
		return true
	})
	if err != nil {
		s.fail(writer, "removing a member", err)
		return
	}
	if err := s.realtime.closeUserConnections(request.Context(), body.UserID); err != nil {
		s.log.Warn("closing a removed member's connections", "error", err)
	}
	// They're no longer a member, so their disconnect events are ignored: tell the daemon they left here, which hands
	// control back to the host if they had it.
	if err := s.realtime.sendToGroup(request.Context(), inGroup(current.ID), map[string]any{
		"version": protocolVersion, "type": typeUserLeft, "userId": body.UserID,
	}); err != nil {
		s.log.Warn("telling the daemon a removed member left", "error", err)
	}
	s.log.Info("member removed", "session", current.ID, "user", body.UserID)
	s.pushPresence(request.Context(), updated)
	writeJSON(writer, http.StatusOK, view(updated, caller, s.now()))
}
