// Package events is the Go side of the NestLaravel Kafka kit: same envelope, outbox, inbox and dead-letter rules.
package events

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Event is what a service publishes. Type is "domain.action", e.g. "orders.created".
type Event struct {
	Type, AggregateType, AggregateID string
	Payload                          map[string]any
	TenantID, CorrelationID          string
}

// Envelope is the message format shared with the PHP services.
type Envelope struct {
	EventID       string         `json:"event_id"`
	EventType     string         `json:"event_type"`
	EventVersion  int            `json:"event_version"`
	Version       int            `json:"version"`
	AggregateID   string         `json:"aggregate_id"`
	AggregateType string         `json:"aggregate_type"`
	OccurredAt    string         `json:"occurred_at"`
	Producer      string         `json:"producer"`
	Source        string         `json:"source"`
	CorrelationID *string        `json:"correlation_id"`
	CausationID   *string        `json:"causation_id"`
	TenantID      string         `json:"tenant_id,omitempty"`
	Traceparent   string         `json:"traceparent,omitempty"`
	Payload       map[string]any `json:"payload"`
}

// MaxVersion is the newest payload schema this service understands.
const MaxVersion = 1

// NewID returns a random (version 4) UUID.
func NewID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func optional(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// Publish stores the event in the outbox using your transaction: it is sent only if the change commits.
func Publish(ctx context.Context, tx *sql.Tx, producer, topic string, event Event) error {
	if event.Payload == nil {
		event.Payload = map[string]any{}
	}
	envelope := Envelope{
		EventID: NewID(), EventType: event.Type, EventVersion: 1, Version: 1,
		AggregateID: event.AggregateID, AggregateType: event.AggregateType,
		OccurredAt: time.Now().UTC().Format("2006-01-02T15:04:05-07:00"),
		Producer:   producer, Source: producer,
		CorrelationID: optional(event.CorrelationID), CausationID: optional(causation(ctx)),
		TenantID: event.TenantID, Payload: event.Payload,
	}
	body, err := json.Marshal(envelope)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO outbox_messages (event_id, event_type, aggregate_id, topic, payload) VALUES ($1, $2, $3, $4, $5)`,
		envelope.EventID, envelope.EventType, envelope.AggregateID, topic, string(body))
	return err
}

type causationKey struct{}

// Events published while handling another event record it as their cause.
func causation(ctx context.Context) string {
	id, _ := ctx.Value(causationKey{}).(string)
	return id
}

// ErrInvalid marks a message that can never be processed: it goes straight to the dead-letter topic.
var ErrInvalid = errors.New("invalid event")

// NonRetryable wraps a handler error that retrying cannot fix.
func NonRetryable(err error) error { return fmt.Errorf("%w: %w", ErrInvalid, err) }

// Parse validates an incoming message the way the PHP consumer does.
func Parse(value []byte) (Envelope, error) {
	var e Envelope
	if err := json.Unmarshal(value, &e); err != nil {
		// PHP encodes an empty payload as [], which is a valid event.
		var loose map[string]any
		if json.Unmarshal(value, &loose) != nil {
			return e, fmt.Errorf("%w: not a JSON object", ErrInvalid)
		}
		if list, ok := loose["payload"].([]any); !ok || len(list) != 0 {
			return e, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		loose["payload"] = map[string]any{}
		fixed, err := json.Marshal(loose)
		if err != nil || json.Unmarshal(fixed, &e) != nil {
			return e, fmt.Errorf("%w: unreadable envelope", ErrInvalid)
		}
	}
	if e.EventVersion == 0 {
		e.EventVersion = max(e.Version, 1)
	}
	switch {
	case e.EventID == "" || len(e.EventID) > 191 || e.EventType == "" || len(e.EventType) > 191:
		return e, fmt.Errorf("%w: event_id and event_type are required", ErrInvalid)
	case e.AggregateType == "" || e.Payload == nil:
		return e, fmt.Errorf("%w: aggregate_type and payload are required", ErrInvalid)
	case e.EventVersion < 1 || e.EventVersion > MaxVersion:
		return e, fmt.Errorf("%w: unsupported event_version %d", ErrInvalid, e.EventVersion)
	}
	return e, nil
}
