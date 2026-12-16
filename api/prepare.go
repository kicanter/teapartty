package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

// Starting a session's container takes Azure about half a minute, so the lobby has the API start one as soon as it
// opens: a prepared session, unnamed and closed to joins. Clicking "New session" claims it (names it, opens it), and
// by then it's usually running. One that isn't claimed within preparedTimeout is ended by cleanup, so a lobby visit
// costs at most a few minutes of container time. Prepared sessions count toward maxHostedSessions. A prepared session
// runs the image the lobby asked for (the one the host last picked): asking for another ends it and prepares a new one.
const preparedTimeout = 5 * time.Minute

// POST /api/v1/sessions {"prepare": true, "image": "..."}: the caller's prepared session, started now unless they
// already have one with that image.
// Quietly answers 204 when they can't have one (one more would reach their limit), since the lobby then just creates
// a session when asked.
func (s *server) prepareSession(writer http.ResponseWriter, ctx context.Context, caller principal, image string, ownImage bool) {
	open, err := s.store.openFor(ctx, caller.user)
	if err != nil {
		s.fail(writer, "listing sessions", err)
		return
	}
	hosted := 0
	for _, current := range open {
		if current.HostUserID != caller.user.String() {
			continue
		}
		if current.Prepared {
			if sameImage(current.Image, image) {
				writeJSON(writer, http.StatusOK, map[string]string{"id": current.ID})
				return
			}
			if err := s.endSession(ctx, current.ID, endedOther); err != nil {
				s.log.Warn("ending a prepared session for another image", "session", current.ID, "error", err)
			}
			continue
		}
		hosted++
	}
	if hosted >= maxHostedSessions {
		writer.WriteHeader(http.StatusNoContent)
		return
	}
	created, err := s.startSession(ctx, caller, "", true, image, ownImage)
	if err != nil {
		s.failStarting(writer, "preparing a session", err)
		return
	}
	s.log.Info("session prepared", "session", created.ID, "host", caller.user.String())
	writeJSON(writer, http.StatusCreated, map[string]string{"id": created.ID})
}

// POST /api/v1/sessions/{id}/claim {"title": "...", "image": "..."}, host only: makes a prepared session theirs. Its
// lifetime starts now. The image must be the one it was prepared with (409 otherwise, and the lobby creates one).
func (s *server) claimSession(writer http.ResponseWriter, request *http.Request, caller principal) {
	current, ok := s.readSession(writer, request)
	if !ok {
		return
	}
	if current.HostUserID != caller.user.String() || !current.Prepared || current.Status == statusEnded {
		writeError(writer, http.StatusConflict, "that session can't be claimed; create a new one")
		return
	}
	if s.refuseWhilePaused(writer, request.Context()) {
		return
	}
	var body struct {
		Title string `json:"title"`
		Image string `json:"image"`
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
	image, _, err := normalizeImage(body.Image)
	if err != nil {
		writeError(writer, http.StatusBadRequest, err.Error())
		return
	}
	if !sameImage(current.Image, image) {
		writeError(writer, http.StatusConflict, "that session was prepared with another image; create a new one")
		return
	}
	now := s.now().UTC()
	claimed, err := s.store.update(request.Context(), current.ID, func(stored *session) bool {
		if !stored.Prepared || stored.Status == statusEnded {
			return false
		}
		stored.Prepared, stored.Title, stored.CreatedAt = false, title, now
		return true
	})
	if err != nil {
		s.fail(writer, "claiming a session", err)
		return
	}
	if claimed.Prepared || claimed.Status == statusEnded {
		writeError(writer, http.StatusConflict, "that session can't be claimed; create a new one")
		return
	}
	s.log.Info("session created", "session", claimed.ID, "host", caller.user.String(), "prepared", true)
	writeJSON(writer, http.StatusOK, map[string]string{"id": claimed.ID, "title": claimed.Title, "url": "/s/" + claimed.ID})
}

// Whether a session's stored image is the one asked for. Sessions from before images ran base.
func sameImage(stored, image string) bool {
	if stored == "" {
		stored = baseImage
	}
	return stored == image
}

// Ends the caller's prepared sessions, if any.
func (s *server) endPrepared(ctx context.Context, caller principal) {
	open, err := s.store.openFor(ctx, caller.user)
	if err != nil {
		s.log.Warn("listing sessions to end prepared ones", "error", err)
		return
	}
	for _, current := range open {
		if current.Prepared && current.HostUserID == caller.user.String() {
			if err := s.endSession(ctx, current.ID, endedOther); err != nil {
				s.log.Warn("ending a prepared session", "session", current.ID, "error", err)
			}
		}
	}
}
