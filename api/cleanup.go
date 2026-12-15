package main

import (
	"context"
	"errors"
	"net/http"
)

// Ends sessions that are over but still have a daemon running: the daemon exited (its container finished), the
// session hit its lifetime, its daemon never connected, the host has been away too long, or it ended without its
// sandbox being stopped. Runs on a timer
// (the `cleanup` function in Azure, every minute, and a goroutine locally).
func (s *server) cleanup(ctx context.Context) {
	sandboxes, err := s.sandboxes.list(ctx)
	if err != nil {
		s.log.Error("listing sandboxes", "error", err)
		return
	}
	for _, sandbox := range sandboxes {
		current, err := s.store.read(ctx, sandbox.sessionID)
		reason := ""
		switch {
		case errors.Is(err, errNotFound):
			reason = "no session"
		case err != nil:
			s.log.Error("reading a session", "session", sandbox.sessionID, "error", err)
			continue
		case current.Status == statusEnded:
			reason = "session ended"
		case sandbox.finished:
			reason = "daemon exited"
		case s.now().Sub(current.CreatedAt) > sessionLifetime:
			reason = "lifetime reached"
		case current.Status == statusStarting && s.now().Sub(current.CreatedAt) > startTimeout:
			reason = "daemon never connected"
		case current.HostAwaySince != nil && s.now().Sub(*current.HostAwaySince) > hostAwayGrace:
			reason = "host away too long"
		default:
			continue
		}
		s.log.Info("cleaning up a session", "session", sandbox.sessionID, "reason", reason)
		if err := s.endSession(ctx, sandbox.sessionID); err != nil && !errors.Is(err, errNotFound) {
			s.log.Error("ending a session", "session", sandbox.sessionID, "error", err)
		}
	}
}

// The Functions host's timer invocation. A custom handler answers with an (empty) invocation response.
func (s *server) cleanupTimer(writer http.ResponseWriter, request *http.Request) {
	s.cleanup(request.Context())
	writeJSON(writer, http.StatusOK, map[string]any{"Outputs": map[string]any{}, "Logs": []string{}, "ReturnValue": nil})
}
