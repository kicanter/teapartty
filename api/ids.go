package main

import (
	"crypto/rand"
	"errors"
	"fmt"
	"strings"
)

// Session ids are 16 random lowercase letters and digits (base32, 80 bits): unguessable, and safe in group names
// (`s:<id>:in`), container group names (`session-<id>`), URLs, and Web PubSub user ids, where `/` separates the parts.
const sessionIDAlphabet = "abcdefghijklmnopqrstuvwxyz234567"
const sessionIDLength = 16

func newSessionID() string { return strings.ToLower(rand.Text())[:sessionIDLength] }

func validSessionID(id string) bool {
	if len(id) != sessionIDLength {
		return false
	}
	for _, character := range id {
		if !strings.ContainsRune(sessionIDAlphabet, character) {
			return false
		}
	}
	return true
}

// A user as Static Web Apps' sign-in identifies them: the provider (`aad`, `github`) and its id for the user.
// Members are stored by this unscoped id, `<provider>/<providerUserID>`.
type userID struct {
	provider       string
	providerUserID string
}

func (user userID) String() string { return user.provider + "/" + user.providerUserID }

// The user's Web PubSub identity in one session, `<session>/<provider>/<providerUserID>`. Each session gets its own,
// so Web PubSub's events (which carry only the user id) say which session they're about.
func (user userID) scoped(sessionID string) string { return sessionID + "/" + user.String() }

func parseUserID(text string) (userID, error) {
	provider, providerUserID, found := strings.Cut(text, "/")
	if !found || provider == "" || providerUserID == "" || strings.Contains(providerUserID, "/") {
		return userID{}, fmt.Errorf("not a user id: %q", text)
	}
	return userID{provider: provider, providerUserID: providerUserID}, nil
}

// The daemon's Web PubSub identity in its session. "daemon" isn't a sign-in provider, so it can't collide with a user.
func daemonUserID(sessionID string) string { return sessionID + "/daemon" }

// What a Web PubSub user id refers to: a session's daemon, or a user in a session.
type scopedID struct {
	sessionID string
	isDaemon  bool
	user      userID
}

func parseScopedID(text string) (scopedID, error) {
	sessionID, rest, found := strings.Cut(text, "/")
	if !found || !validSessionID(sessionID) {
		return scopedID{}, fmt.Errorf("not a session-scoped user id: %q", text)
	}
	if rest == "daemon" {
		return scopedID{sessionID: sessionID, isDaemon: true}, nil
	}
	user, err := parseUserID(rest)
	if err != nil {
		return scopedID{}, errors.New("not a session-scoped user id: " + text)
	}
	return scopedID{sessionID: sessionID, user: user}, nil
}

// Group names, from src/libteapartty/lib.odin.
func inGroup(sessionID string) string  { return "s:" + sessionID + ":in" }
func outGroup(sessionID string) string { return "s:" + sessionID + ":out" }

// Users share their pointers here, with each other and without the daemon.
func pointersGroup(sessionID string) string { return "s:" + sessionID + ":pointers" }
