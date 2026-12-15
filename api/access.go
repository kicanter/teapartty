package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"unicode"
)

// Who may join a session. Members always may (and the host is one). Otherwise it's invite-only unless the host turns
// on link sharing, which lets anyone signed in who has the link join.
//
// An invite names someone by sign-in provider and the name that provider's sign-in reports (Static Web Apps'
// userDetails: a GitHub username, a Microsoft account's email), compared case-insensitively. The provider is always
// explicit, so the same name on two providers is two different people.
type invite struct {
	Provider string `json:"provider"` // one of signInProviders
	Name     string `json:"name"`     // lowercase
}

// The sign-in options, by Static Web Apps' provider id. Adding one (e.g. a custom OpenID Connect provider) means adding
// it here and to the page's sign-in buttons.
var signInProviders = map[string]string{"aad": "Microsoft", "github": "GitHub"}

const (
	maxInvites        = 50
	maxInviteNameSize = 254
)

func parseInvite(provider, name string) (invite, error) {
	if _, known := signInProviders[provider]; !known {
		return invite{}, fmt.Errorf("unknown sign-in provider %q", provider)
	}
	name = strings.ToLower(strings.TrimSpace(name))
	if name == "" || len(name) > maxInviteNameSize || strings.ContainsFunc(name, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return invite{}, fmt.Errorf("%q isn't a name a sign-in would report", name)
	}
	return invite{Provider: provider, Name: name}, nil
}

func (s *session) invites(caller principal) bool {
	for _, invited := range s.Invited {
		if invited.Provider == caller.user.provider && strings.EqualFold(invited.Name, caller.name) {
			return true
		}
	}
	return false
}

func (s *session) removed(caller principal) bool {
	return containsInvite(s.Removed, invite{Provider: caller.user.provider, Name: strings.ToLower(caller.name)})
}

// An explicit invite lets anyone in, even someone removed. Otherwise removed people stay out, and everyone else needs to
// be a member already or have link sharing.
func (s *session) mayJoin(caller principal) bool {
	if s.invites(caller) {
		return true
	}
	return !s.removed(caller) && (s.member(caller.user) != nil || s.LinkSharing)
}

// PUT /api/v1/sessions/{id}/access {"linkSharing": bool, "invited": [{"provider": "github", "name": "harry"}]}, host
// only.
// Replaces the invite list. Removing someone stops them joining again but doesn't remove a current member.
func (s *server) setAccess(writer http.ResponseWriter, request *http.Request, caller principal) {
	current, ok := s.readSession(writer, request)
	if !ok {
		return
	}
	if current.HostUserID != caller.user.String() {
		writeError(writer, http.StatusForbidden, "only the host can change who may join")
		return
	}
	var body struct {
		LinkSharing bool     `json:"linkSharing"`
		Invited     []invite `json:"invited"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(writer, request.Body, 16384)).Decode(&body); err != nil {
		writeError(writer, http.StatusBadRequest, `body must be JSON like {"linkSharing": false, "invited": [{"provider": "github", "name": "harry"}]}`)
		return
	}
	if len(body.Invited) > maxInvites {
		writeError(writer, http.StatusBadRequest, fmt.Sprintf("at most %d invites", maxInvites))
		return
	}
	invited := []invite{}
	for _, requested := range body.Invited {
		parsed, err := parseInvite(requested.Provider, requested.Name)
		if err != nil {
			writeError(writer, http.StatusBadRequest, err.Error())
			return
		}
		if !containsInvite(invited, parsed) {
			invited = append(invited, parsed)
		}
	}
	updated, err := s.store.update(request.Context(), current.ID, func(stored *session) bool {
		stored.LinkSharing = body.LinkSharing
		stored.Invited = invited
		return true
	})
	if err != nil {
		s.fail(writer, "changing who may join", err)
		return
	}
	writeJSON(writer, http.StatusOK, view(updated, caller, s.now()))
}

func containsInvite(invites []invite, wanted invite) bool {
	for _, existing := range invites {
		if existing == wanted {
			return true
		}
	}
	return false
}
