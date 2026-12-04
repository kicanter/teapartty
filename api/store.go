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
}

type member struct {
	UserID   string    `json:"userId"` // unscoped
	Name     string    `json:"name"`
	Online   bool      `json:"online"`
	JoinedAt time.Time `json:"joinedAt"`
}

const (
	statusStarting = "starting" // container created, daemon not connected yet
	statusActive   = "active"   // daemon connected
	statusEnded    = "ended"

	sessionLifetime = 4 * time.Hour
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
	for i := range s.Members {
		s.Members[i].Online = false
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
}

func newMemoryStore() *memoryStore { return &memoryStore{sessions: map[string]*session{}} }

func clone(s *session) *session {
	copied := *s
	copied.Members = slices.Clone(s.Members)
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
