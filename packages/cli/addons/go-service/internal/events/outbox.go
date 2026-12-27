package events

import (
	"context"
	"database/sql"
	"log/slog"
	"time"

	"github.com/segmentio/kafka-go"
)

// Writer is the part of kafka.Writer used here.
type Writer interface {
	WriteMessages(ctx context.Context, messages ...kafka.Message) error
}

// Outbox sends stored events. Several publishers may run: a row is locked while it is being sent.
type Outbox struct {
	DB          *sql.DB
	Writer      Writer
	MaxAttempts int
	DLQSuffix   string
}

// Run publishes until ctx ends.
func (o Outbox) Run(ctx context.Context) {
	for ctx.Err() == nil {
		sent, err := o.PublishOne(ctx)
		if err != nil {
			slog.Error("outbox", "error", err)
		}
		if !sent {
			select {
			case <-ctx.Done():
			case <-time.After(time.Second):
			}
		}
	}
}

// PublishOne sends the oldest due event and reports whether there was one. The row lock is the claim:
// a publisher that dies releases it, so nothing is stuck. A crash after sending sends again (at least once).
func (o Outbox) PublishOne(ctx context.Context) (bool, error) {
	tx, err := o.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()

	var id int64
	var attempts int
	var eventID, eventType, aggregateID, topic string
	var payload []byte
	err = tx.QueryRowContext(ctx, `SELECT id, attempts, event_id, event_type, aggregate_id, topic, payload FROM outbox_messages
		WHERE status = 'pending' AND available_at <= now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`).
		Scan(&id, &attempts, &eventID, &eventType, &aggregateID, &topic, &payload)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}

	message := kafka.Message{Topic: topic, Key: []byte(aggregateID), Value: payload, Headers: []kafka.Header{
		{Key: "event_id", Value: []byte(eventID)},
		{Key: "event_type", Value: []byte(eventType)},
	}}
	send, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	failure := o.Writer.WriteMessages(send, message)

	switch {
	case failure == nil:
		_, err = tx.ExecContext(ctx, `UPDATE outbox_messages SET status = 'published', attempts = attempts + 1, published_at = now(), last_error = NULL WHERE id = $1`, id)
	case attempts+1 >= o.MaxAttempts:
		_, err = tx.ExecContext(ctx, `UPDATE outbox_messages SET status = 'failed', attempts = attempts + 1, last_error = $2 WHERE id = $1`, id, failure.Error())
		message.Topic += o.DLQSuffix
		message.Headers = append(message.Headers, kafka.Header{Key: "dlq_reason", Value: []byte(failure.Error())})
		// Best effort: the row stays "failed" in the database either way.
		if dlq := o.Writer.WriteMessages(send, message); dlq != nil {
			slog.Error("outbox: could not dead-letter", "event_id", eventID, "error", dlq)
		}
	default:
		// 30 s, 60 s, 120 s ... at most 15 minutes.
		delay := min(30*time.Second<<attempts, 15*time.Minute)
		_, err = tx.ExecContext(ctx, `UPDATE outbox_messages SET attempts = attempts + 1, last_error = $2, available_at = now() + make_interval(secs => $3) WHERE id = $1`, id, failure.Error(), delay.Seconds())
	}
	if err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, failure
}
