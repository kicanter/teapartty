package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
)

// The signed-in user, from the x-ms-client-principal header that Static Web Apps adds to every /api request after
// sign-in. The Function App is linked to the Static Web App, which makes it accept requests only from the Static Web
// App, so the header can't come from anyone else. Locally, web/serve.ts plays that part.
type principal struct {
	user  userID
	name  string
	roles []string // Static Web Apps roles, e.g. "authenticated", "admin"
}

type clientPrincipal struct {
	IdentityProvider string   `json:"identityProvider"`
	UserID           string   `json:"userId"`
	UserDetails      string   `json:"userDetails"`
	UserRoles        []string `json:"userRoles"`
}

var errNotSignedIn = errors.New("not signed in")

func principalFrom(request *http.Request) (principal, error) {
	header := request.Header.Get("x-ms-client-principal")
	if header == "" {
		return principal{}, errNotSignedIn
	}
	decoded, err := base64.StdEncoding.DecodeString(header)
	if err != nil {
		return principal{}, errNotSignedIn
	}
	var client clientPrincipal
	if err := json.Unmarshal(decoded, &client); err != nil || client.IdentityProvider == "" || client.UserID == "" {
		return principal{}, errNotSignedIn
	}
	user, err := parseUserID(client.IdentityProvider + "/" + client.UserID)
	if err != nil {
		return principal{}, errNotSignedIn
	}
	name := client.UserDetails
	if name == "" {
		name = client.UserID
	}
	return principal{user: user, name: name, roles: client.UserRoles}, nil
}
