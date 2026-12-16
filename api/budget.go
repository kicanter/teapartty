package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// The budget pause. When a resource group's monthly budget is reached, Azure Monitor calls POST /api/v1/budget/alert
// (an action group's secure webhook, see infra/budget.tf). That pauses teapartty: every open session ends at once,
// with the reason, and new sessions and joins are refused, until an admin (a Static Web Apps user with the "admin"
// role) resumes it from the lobby. Budgets lag the spending by up to a day, so this is a backstop, not a limit.

// The app role Azure Monitor's secure webhooks carry, and the app it calls as (the "AzNS AAD Webhook" service
// principal, the same in every tenant).
const (
	secureWebhookRole   = "ActionGroupsSecureWebhook"
	azureMonitorWebhook = "461e8683-5575-4561-ac7f-899cc907d62a"
	adminRole           = "admin"
)

// Azure Monitor's webhook calls carry an Entra ID token addressed to our budget app registration. Accepted only if
// Entra signed it for our tenant, it's for that app, it's from Azure Monitor, and it carries the webhook role.
type entraWebhookAuth struct {
	tenantID  string
	audiences []string // the app's client id, and its identifier URI
	keys      *entraKeys
}

func (e *entraWebhookAuth) verify(request *http.Request) error {
	if len(e.audiences) == 0 {
		return errors.New("budget alerts aren't configured (no BUDGET_AUDIENCE)")
	}
	raw, found := strings.CutPrefix(request.Header.Get("Authorization"), "Bearer ")
	if !found {
		return errors.New("no bearer token")
	}
	token, err := jwt.Parse(raw, e.keys.lookup,
		jwt.WithValidMethods([]string{"RS256"}),
		jwt.WithExpirationRequired(),
		jwt.WithLeeway(5*time.Minute))
	if err != nil {
		return err
	}
	claims, _ := token.Claims.(jwt.MapClaims)
	audiences, _ := claims.GetAudience()
	if !slices.ContainsFunc(audiences, func(audience string) bool { return slices.Contains(e.audiences, audience) }) {
		return fmt.Errorf("token for %v, not our budget app", audiences)
	}
	issuer, _ := claims["iss"].(string)
	if issuer != "https://sts.windows.net/"+e.tenantID+"/" && issuer != "https://login.microsoftonline.com/"+e.tenantID+"/v2.0" {
		return fmt.Errorf("token from issuer %q", issuer)
	}
	app, _ := claims["appid"].(string)
	if app == "" {
		app, _ = claims["azp"].(string)
	}
	if app != azureMonitorWebhook {
		return fmt.Errorf("token for app %q, not Azure Monitor", app)
	}
	roles, _ := claims["roles"].([]any)
	if !slices.ContainsFunc(roles, func(role any) bool { return role == secureWebhookRole }) {
		return errors.New("token without the secure webhook role")
	}
	return nil
}

// Answers 503 and returns true while teapartty is paused.
func (s *server) refuseWhilePaused(writer http.ResponseWriter, ctx context.Context) bool {
	state, err := s.store.pause(ctx)
	if err != nil {
		s.fail(writer, "reading the pause state", err)
		return true
	}
	if state.Paused {
		writeError(writer, http.StatusServiceUnavailable, "teapartty is paused: "+state.Reason+". An admin can resume it.")
		return true
	}
	return false
}

// GET /api/v1/status: whether teapartty is paused, and whether the caller may resume it.
func (s *server) status(writer http.ResponseWriter, request *http.Request, caller principal) {
	state, err := s.store.pause(request.Context())
	if err != nil {
		s.fail(writer, "reading the pause state", err)
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"paused": state.Paused, "reason": state.Reason,
		"admin": slices.Contains(caller.roles, adminRole)})
}

// POST /api/v1/admin/resume, admins only: lifts the pause.
func (s *server) resume(writer http.ResponseWriter, request *http.Request, caller principal) {
	if !slices.Contains(caller.roles, adminRole) {
		writeError(writer, http.StatusForbidden, "only an admin can resume teapartty")
		return
	}
	if err := s.store.setPause(request.Context(), pauseState{}); err != nil {
		s.fail(writer, "resuming", err)
		return
	}
	s.log.Warn("resumed by an admin", "admin", caller.user.String())
	writer.WriteHeader(http.StatusNoContent)
}

// POST /api/v1/budget/alert: Azure Monitor says a budget was reached. Pauses teapartty and ends every open session.
func (s *server) budgetAlert(writer http.ResponseWriter, request *http.Request) {
	if err := s.budget.verify(request); err != nil {
		s.log.Warn("rejected a budget alert", "error", err)
		writeError(writer, http.StatusUnauthorized, "not a budget alert from our Azure Monitor")
		return
	}
	alert, _ := io.ReadAll(io.LimitReader(request.Body, 64<<10))
	ctx := request.Context()
	if err := s.store.setPause(ctx, pauseState{Paused: true, Since: s.now().UTC(), Reason: "this month's budget was reached"}); err != nil {
		s.fail(writer, "pausing", err)
		return
	}
	s.log.Warn("budget reached: paused, ending every session", "alert", string(alert))
	open, err := s.store.allOpen(ctx)
	if err != nil {
		s.fail(writer, "listing sessions", err)
		return
	}
	for _, current := range open {
		if err := s.endSession(ctx, current.ID, endedPaused); err != nil {
			s.log.Error("ending a session for the pause", "session", current.ID, "error", err)
		}
	}
	writer.WriteHeader(http.StatusOK)
}
