package events

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"time"

	"github.com/segmentio/kafka-go"
)

// Handler does the business work. Write through tx: the change and the "already handled" mark commit together.
type Handler func(ctx context.Context, tx *sql.Tx, event Envelope) error

// Consumer runs handlers for incoming events.
type Consumer struct {
	DB         *sql.DB
	DeadLetter Writer
	Group      string
	DLQSuffix  string
	Retries    int
	Backoff    time.Duration
	// Handlers by event type. Other types on the same topic are skipped.
	Handlers map[string]Handler
}

// Reader is the part of kafka.Reader used here.
type Reader interface {
	FetchMessage(ctx context.Context) (kafka.Message, error)
	CommitMessages(ctx context.Context, messages ...kafka.Message) error
}

// Run consumes until ctx ends. It returns an error rather than skip a message it could neither handle nor park.
func (c Consumer) Run(ctx context.Context, reader Reader) error {
	for {
		message, err := reader.FetchMessage(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			return err
		}
		if err := c.Process(ctx, message); err != nil {
			return err
		}
		if err := reader.CommitMessages(context.WithoutCancel(ctx), message); err != nil {
			return err
		}
	}
}

// Process handles one message. nil means it is safe to commit: handled, duplicate, ignored or dead-lettered.
func (c Consumer) Process(ctx context.Context, message kafka.Message) error {
	event, failure := Parse(message.Value)
	if failure == nil {
		handler, wanted := c.Handlers[event.EventType]
		if !wanted {
			return nil
		}
		for attempt := 1; ; attempt++ {
			if failure = c.once(context.WithValue(ctx, causationKey{}, event.EventID), event, handler); failure == nil {
				return nil
			}
			if errors.Is(failure, ErrInvalid) || attempt > c.Retries {
				break
			}
			slog.Warn("consumer attempt failed", "event_id", event.EventID, "attempt", attempt, "error", failure)
			select {
			case <-ctx.Done():
				return ctx.Err() // not committed: delivered again after restart
			case <-time.After(min(c.Backoff<<(attempt-1), 5*time.Second)):
			}
		}
	}
	return c.deadLetter(ctx, message, failure)
}

func (c Consumer) once(ctx context.Context, event Envelope, handler Handler) error {
	tx, err := c.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	result, err := tx.ExecContext(ctx, `INSERT INTO inbox_events (consumer, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, c.Group, event.EventID)
	if err != nil {
		return err
	}
	if rows, err := result.RowsAffected(); err != nil || rows == 0 {
		return err // duplicate
	}
	if err := handler(ctx, tx, event); err != nil {
		return err
	}
	return tx.Commit()
}

func (c Consumer) deadLetter(ctx context.Context, message kafka.Message, failure error) error {
	slog.Error("dead-lettering message", "topic", message.Topic, "offset", message.Offset, "error", failure)
	return c.DeadLetter.WriteMessages(ctx, kafka.Message{
		Topic: message.Topic + c.DLQSuffix,
		Key:   message.Key,
		Value: message.Value,
		Headers: append(message.Headers,
			kafka.Header{Key: "dlq_reason", Value: []byte(failure.Error())},
			kafka.Header{Key: "original_topic", Value: []byte(message.Topic)},
			kafka.Header{Key: "dlq_at", Value: []byte(time.Now().UTC().Format(time.RFC3339))},
		),
	})
}
