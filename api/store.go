package main

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"
)

// One document per session in the registry. Control state isn't here: it lives only in the session's daemon.
type session struct {
	ID         string    `json:"id"`
	Title      string    `json:"title"`
	HostUserID string    `json:"hostUserId"` // unscoped `<provider>/<providerUserID>`
	Status     string    `json:"status"`     // statusStarting, statusActive, or statusEnded
	Members    []member  `json:"members"`
	CreatedAt  time.Time `json:"createdAt"`
	TTL        int       `json:"ttl"` // seconds until Cosmos DB deletes the document
	// Who may join besides members: invited people, or with link sharing on, anyone signed in with the link.
	Invited     []invite `json:"invited"`
	LinkSharing bool     `json:"linkSharing"`
	// When the host's last connection closed. The session ends if they're away for hostAwayGrace.
	HostAwaySince *time.Time `json:"hostAwaySince,omitempty"`
	// Members the host removed. They can't rejoin, even with link sharing, unless the host invites them again.
	Removed []invite `json:"removed,omitempty"`
	// Started ahead of time while its host is in the lobby, and not theirs yet: hidden from lists, closed to joins, and
	// ended by cleanup if not claimed within preparedTimeout (see prepare.go).
	Prepared bool `json:"prepared,omitempty"`
	// What it runs: normalizeImage's form (images.go). Empty in sessions from before images, which ran base.
	Image string `json:"image,omitempty"`
}

// Whether teapartty is paused, e.g. because the month's budget was reached (see budget.go). Kept in the same container
// as the sessions, in a document of its own that never expires.
type pauseState struct {
	Paused bool      `json:"paused"`
	Since  time.Time `json:"since,omitzero"`
	Reason string    `json:"reason,omitempty"`
}

type member struct {
	UserID   string    `json:"userId"` // unscoped
	Name     string    `json:"name"`
	Online   bool      `json:"online"` // has at least one connection
	JoinedAt time.Time `json:"joinedAt"`
	// Their open Web PubSub connections (one per tab), so closing one tab of several doesn't count as leaving.
	Connections []string `json:"connections,omitempty"`
	HandRaised  bool     `json:"handRaised"` // asking the host for control
}

const (
	statusStarting = "starting" // container created, daemon not connected yet
	statusActive   = "active"   // daemon connected
	statusEnded    = "ended"

	sessionLifetime = 4 * time.Hour
	hostAwayGrace   = 10 * time.Minute
	// How long an ended session's document stays readable, so its page can say it ended.
	endedRetention = 10 * time.Minute
)

func (s *session) member(user userID) *member {
	for i := range s.Members {
		if s.Members[i].UserID == user.String() {
			return &s.Members[i]
		}
	}
	return nil
}

func (s *session) end() {
	s.Status = statusEnded
	s.TTL = int(endedRetention / time.Second)
	s.HostAwaySince = nil
	for i := range s.Members {
		s.Members[i].Online = false
		s.Members[i].Connections = nil
	}
}

var (
	errNotFound = errors.New("session not found")
	errConflict = errors.New("session changed concurrently")
)

// Where sessions are kept: Cosmos DB in Azure, memory locally.
type store interface {
	create(ctx context.Context, s *session) error
	read(ctx context.Context, id string) (*session, error)
	// Applies change to the current document and writes it back, retrying if someone else wrote it first. change
	// returns false to leave the document as it is.
	update(ctx context.Context, id string, change func(s *session) bool) (*session, error)
	// How many sessions the user hosts that haven't ended.
	countHostedBy(ctx context.Context, user userID) (int, error)
	// The sessions that haven't ended which the user hosts or is a member of (including prepared ones).
	openFor(ctx context.Context, user userID) ([]*session, error)
	// Every session that hasn't ended.
	allOpen(ctx context.Context) ([]*session, error)
	pause(ctx context.Context) (pauseState, error)
	setPause(ctx context.Context, state pauseState) error
}

// Retries an optimistic read-modify-write a few times.
func updateWithRetry(ctx context.Context, attempt func() (*session, error)) (*session, error) {
	for range 5 {
		updated, err := attempt()
		if !errors.Is(err, errConflict) {
			return updated, err
		}
	}
	return nil, errConflict
}

type memoryStore struct {
	mutex    sync.Mutex
	sessions map[string]*session
	paused   pauseState
}

func newMemoryStore() *memoryStore { return &memoryStore{sessions: map[string]*session{}} }

func clone(s *session) *session {
	copied := *s
	copied.Members = slices.Clone(s.Members)
	for i := range copied.Members {
		copied.Members[i].Connections = slices.Clone(s.Members[i].Connections)
	}
	copied.Invited = slices.Clone(s.Invited)
	copied.Removed = slices.Clone(s.Removed)
	if s.HostAwaySince != nil {
		since := *s.HostAwaySince
		copied.HostAwaySince = &since
	}
	return &copied
}

func (m *memoryStore) create(ctx context.Context, s *session) error {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	if _, exists := m.sessions[s.ID]; exists {
		return errConflict
	}
	m.sessions[s.ID] = clone(s)
	return nil
}

func (m *memoryStore) read(ctx context.Context, id string) (*session, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	s, exists := m.sessions[id]
	if !exists {
		return nil, errNotFound
	}
	return clone(s), nil
}

func (m *memoryStore) countHostedBy(ctx context.Context, user userID) (int, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	count := 0
	for _, s := range m.sessions {
		if s.HostUserID == user.String() && s.Status != statusEnded {
			count++
		}
	}
	return count, nil
}

func (m *memoryStore) openFor(ctx context.Context, user userID) ([]*session, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	var open []*session
	for _, s := range m.sessions {
		if s.Status != statusEnded && (s.HostUserID == user.String() || s.member(user) != nil) {
			open = append(open, clone(s))
		}
	}
	return open, nil
}

func (m *memoryStore) allOpen(ctx context.Context) ([]*session, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	var open []*session
	for _, s := range m.sessions {
		if s.Status != statusEnded {
			open = append(open, clone(s))
		}
	}
	return open, nil
}

func (m *memoryStore) pause(ctx context.Context) (pauseState, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	return m.paused, nil
}

func (m *memoryStore) setPause(ctx context.Context, state pauseState) error {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	m.paused = state
	return nil
}

func (m *memoryStore) update(ctx context.Context, id string, change func(s *session) bool) (*session, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	s, exists := m.sessions[id]
	if !exists {
		return nil, errNotFound
	}
	updated := clone(s)
	if change(updated) {
		m.sessions[id] = clone(updated)
	}
	return updated, nil
}
