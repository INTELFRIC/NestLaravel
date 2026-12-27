package events_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"testing"

	"github.com/segmentio/kafka-go"

	"service/internal/database"
	"service/internal/events"
)

type broker struct {
	messages []kafka.Message
	down     bool
}

func (b *broker) WriteMessages(_ context.Context, messages ...kafka.Message) error {
	if b.down {
		return errors.New("broker down")
	}
	b.messages = append(b.messages, messages...)
	return nil
}

func TestParse(t *testing.T) {
	base := `"event_id":"1","event_type":"a.b","aggregate_id":"1","aggregate_type":"a"`
	if _, err := events.Parse([]byte(`{` + base + `,"payload":[]}`)); err != nil {
		t.Errorf("an empty PHP payload must be accepted: %v", err)
	}
	for _, bad := range []string{`nope`, `{}`, `{` + base + `}`, `{` + base + `,"payload":{},"event_version":2}`} {
		if _, err := events.Parse([]byte(bad)); !errors.Is(err, events.ErrInvalid) {
			t.Errorf("%s was accepted", bad)
		}
	}
}

// The delivery rules need Postgres: TEST_DATABASE_URL=postgres://... go test ./...
func testDB(t *testing.T) *sql.DB {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	db, err := database.Open(url)
	if err == nil {
		err = database.Migrate(context.Background(), db)
	}
	if err == nil {
		_, err = db.Exec(`TRUNCATE outbox_messages, inbox_events`)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func publish(t *testing.T, db *sql.DB, commit bool) {
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if err := events.Publish(context.Background(), tx, "test", "test.events", events.Event{Type: "items.created", AggregateType: "items", AggregateID: "1"}); err != nil {
		t.Fatal(err)
	}
	if commit {
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestOutboxSendsOnlyCommittedEventsAndRetries(t *testing.T) {
	db, b, ctx := testDB(t), &broker{}, context.Background()
	outbox := events.Outbox{DB: db, Writer: b, MaxAttempts: 3, DLQSuffix: ".dlq"}

	publish(t, db, false)
	if sent, _ := outbox.PublishOne(ctx); sent {
		t.Fatal("a rolled back event was sent")
	}
	publish(t, db, true)
	b.down = true
	if _, err := outbox.PublishOne(ctx); err == nil {
		t.Fatal("expected the broker error")
	}
	b.down = false
	if sent, _ := outbox.PublishOne(ctx); sent {
		t.Fatal("retried before the backoff ended")
	}
	db.Exec(`UPDATE outbox_messages SET available_at = now()`)
	if sent, err := outbox.PublishOne(ctx); !sent || err != nil || len(b.messages) != 1 {
		t.Fatalf("not sent after recovery: %v", err)
	}
}

func TestConsumerHandlesOnceAndDeadLetters(t *testing.T) {
	db, b, ctx := testDB(t), &broker{}, context.Background()
	handled, attempts := 0, 0
	consumer := events.Consumer{DB: db, DeadLetter: b, Group: "test", DLQSuffix: ".dlq", Retries: 2, Handlers: map[string]events.Handler{
		"a.ok":    func(context.Context, *sql.Tx, events.Envelope) error { handled++; return nil },
		"a.fails": func(context.Context, *sql.Tx, events.Envelope) error { attempts++; return errors.New("boom") },
	}}
	message := func(id, kind string) kafka.Message {
		return kafka.Message{Topic: "t", Value: []byte(`{"event_id":"` + id + `","event_type":"` + kind + `","aggregate_id":"1","aggregate_type":"a","payload":{}}`)}
	}
	for _, m := range []kafka.Message{message("1", "a.ok"), message("1", "a.ok"), message("2", "a.fails"), {Topic: "t", Value: []byte("junk")}} {
		if err := consumer.Process(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	if handled != 1 || attempts != 3 || len(b.messages) != 2 || b.messages[0].Topic != "t.dlq" {
		t.Fatalf("handled %d, attempts %d, dead letters %d", handled, attempts, len(b.messages))
	}
	b.down = true
	if consumer.Process(ctx, kafka.Message{Topic: "t", Value: []byte("junk")}) == nil {
		t.Fatal("a message that could not be parked must not be committed")
	}
}
