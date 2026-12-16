package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/Azure/azure-sdk-for-go/sdk/azcore"
	"github.com/Azure/azure-sdk-for-go/sdk/data/azcosmos"
)

// The session registry in Cosmos DB, partitioned by /id, reached with the Function App's managed identity.
type cosmosStore struct {
	container *azcosmos.ContainerClient
}

func newCosmosStore(endpoint, database, container string, credential azcore.TokenCredential) (*cosmosStore, error) {
	client, err := azcosmos.NewClient(endpoint, credential, nil)
	if err != nil {
		return nil, err
	}
	containerClient, err := client.NewContainer(database, container)
	if err != nil {
		return nil, err
	}
	return &cosmosStore{container: containerClient}, nil
}

func statusCode(err error) int {
	var responseError *azcore.ResponseError
	if errors.As(err, &responseError) {
		return responseError.StatusCode
	}
	return 0
}

func (c *cosmosStore) create(ctx context.Context, s *session) error {
	document, err := json.Marshal(s)
	if err != nil {
		return err
	}
	_, err = c.container.CreateItem(ctx, azcosmos.NewPartitionKeyString(s.ID), document, nil)
	if statusCode(err) == http.StatusConflict {
		return errConflict
	}
	return err
}

func (c *cosmosStore) readWithETag(ctx context.Context, id string) (*session, azcore.ETag, error) {
	response, err := c.container.ReadItem(ctx, azcosmos.NewPartitionKeyString(id), id, nil)
	if statusCode(err) == http.StatusNotFound {
		return nil, "", errNotFound
	}
	if err != nil {
		return nil, "", err
	}
	var s session
	if err := json.Unmarshal(response.Value, &s); err != nil {
		return nil, "", err
	}
	return &s, response.ETag, nil
}

func (c *cosmosStore) read(ctx context.Context, id string) (*session, error) {
	s, _, err := c.readWithETag(ctx, id)
	return s, err
}

func (c *cosmosStore) countHostedBy(ctx context.Context, user userID) (int, error) {
	// A cross-partition query. The SDK doesn't combine aggregates across partitions, so count the ids here.
	query := "SELECT c.id FROM c WHERE c.hostUserId = @host AND c.status != @ended"
	options := &azcosmos.QueryOptions{QueryParameters: []azcosmos.QueryParameter{
		{Name: "@host", Value: user.String()}, {Name: "@ended", Value: statusEnded},
	}}
	pager := c.container.NewQueryItemsPager(query, azcosmos.NewPartitionKey(), options)
	count := 0
	for pager.More() {
		page, err := pager.NextPage(ctx)
		if err != nil {
			return 0, err
		}
		count += len(page.Items)
	}
	return count, nil
}

func (c *cosmosStore) openFor(ctx context.Context, user userID) ([]*session, error) {
	// A cross-partition query, simple filtering only (what the gateway serves). Members are stored unscoped.
	query := "SELECT * FROM c WHERE c.status != @ended AND (c.hostUserId = @user OR ARRAY_CONTAINS(c.members, {\"userId\": @user}, true))"
	options := &azcosmos.QueryOptions{QueryParameters: []azcosmos.QueryParameter{
		{Name: "@user", Value: user.String()}, {Name: "@ended", Value: statusEnded},
	}}
	pager := c.container.NewQueryItemsPager(query, azcosmos.NewPartitionKey(), options)
	var open []*session
	for pager.More() {
		page, err := pager.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, item := range page.Items {
			var s session
			if err := json.Unmarshal(item, &s); err != nil {
				return nil, err
			}
			open = append(open, &s)
		}
	}
	return open, nil
}

func (c *cosmosStore) allOpen(ctx context.Context) ([]*session, error) {
	// A cross-partition query, simple filtering only. The pause document has no status, so it never matches.
	query := "SELECT * FROM c WHERE c.status != @ended AND IS_DEFINED(c.hostUserId)"
	options := &azcosmos.QueryOptions{QueryParameters: []azcosmos.QueryParameter{{Name: "@ended", Value: statusEnded}}}
	pager := c.container.NewQueryItemsPager(query, azcosmos.NewPartitionKey(), options)
	var open []*session
	for pager.More() {
		page, err := pager.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, item := range page.Items {
			var s session
			if err := json.Unmarshal(item, &s); err != nil {
				return nil, err
			}
			open = append(open, &s)
		}
	}
	return open, nil
}

// The pause state's document. Its id isn't a session id (those are 16 characters), so readSession never finds it.
const pauseDocumentID = "pause"

func (c *cosmosStore) pause(ctx context.Context) (pauseState, error) {
	response, err := c.container.ReadItem(ctx, azcosmos.NewPartitionKeyString(pauseDocumentID), pauseDocumentID, nil)
	if statusCode(err) == http.StatusNotFound {
		return pauseState{}, nil
	}
	if err != nil {
		return pauseState{}, err
	}
	var state pauseState
	err = json.Unmarshal(response.Value, &state)
	return state, err
}

func (c *cosmosStore) setPause(ctx context.Context, state pauseState) error {
	document, err := json.Marshal(struct {
		ID string `json:"id"`
		pauseState
		TTL int `json:"ttl"` // never expires
	}{pauseDocumentID, state, -1})
	if err != nil {
		return err
	}
	_, err = c.container.UpsertItem(ctx, azcosmos.NewPartitionKeyString(pauseDocumentID), document, nil)
	return err
}

func (c *cosmosStore) update(ctx context.Context, id string, change func(s *session) bool) (*session, error) {
	return updateWithRetry(ctx, func() (*session, error) {
		s, etag, err := c.readWithETag(ctx, id)
		if err != nil {
			return nil, err
		}
		if !change(s) {
			return s, nil
		}
		document, err := json.Marshal(s)
		if err != nil {
			return nil, err
		}
		// Only replace the version we read. If someone wrote it since, read again and retry.
		_, err = c.container.ReplaceItem(ctx, azcosmos.NewPartitionKeyString(id), id, document,
			&azcosmos.ItemOptions{IfMatchEtag: &etag})
		switch statusCode(err) {
		case http.StatusPreconditionFailed:
			return nil, errConflict
		case http.StatusNotFound:
			return nil, errNotFound
		}
		return s, err
	})
}
