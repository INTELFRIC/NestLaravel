package notifications

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"service/internal/kit"
)

// Waits before the second and third attempt.
var backoff = []time.Duration{30 * time.Second, 5 * time.Minute}

func send(ctx context.Context, id, channel, recipient, subject, body string) error {
	if channel == "email" {
		return kit.SendMail(recipient, subject, body)
	}
	// "log" sends nothing; "twilio" needs the three TWILIO_ values.
	if kit.Env("SMS_DRIVER", "log") == "log" {
		// The number and text are personal data: only the id is logged.
		slog.Info("SMS not sent (SMS_DRIVER=log)", "notification", id)
		return nil
	}
	sid := kit.Env("TWILIO_SID", "")
	endpoint := strings.TrimRight(kit.Env("TWILIO_URL", "https://api.twilio.com"), "/") + "/2010-04-01/Accounts/" + url.PathEscape(sid) + "/Messages.json"
	form := url.Values{"To": {recipient}, "From": {kit.Env("TWILIO_FROM", "")}, "Body": {body}}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.SetBasicAuth(sid, kit.Env("TWILIO_TOKEN", ""))
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 {
		return fmt.Errorf("twilio answered %d", response.StatusCode)
	}
	return nil
}

// deliverOne sends the oldest due message and reports whether there was one. The row lock is the claim:
// a worker that dies releases it. A crash after sending sends again (at least once).
func deliverOne(ctx context.Context, db *sql.DB) (bool, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var id, channel, recipient, subject, body string
	var attempts int
	err = tx.QueryRowContext(ctx, `SELECT id, channel, recipient, subject, body, attempts FROM notifications
		WHERE status = 'queued' AND available_at <= now() ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED`).
		Scan(&id, &channel, &recipient, &subject, &body, &attempts)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	failure := send(ctx, id, channel, recipient, subject, body)
	switch {
	case failure == nil:
		_, err = tx.ExecContext(ctx, `UPDATE notifications SET status = 'sent', sent_at = now(), attempts = attempts + 1, error = NULL WHERE id = $1`, id)
	case attempts < len(backoff):
		_, err = tx.ExecContext(ctx, `UPDATE notifications SET attempts = attempts + 1, available_at = now() + make_interval(secs => $2) WHERE id = $1`, id, backoff[attempts].Seconds())
	default:
		text := []rune(failure.Error())
		_, err = tx.ExecContext(ctx, `UPDATE notifications SET status = 'failed', attempts = attempts + 1, error = $2 WHERE id = $1`, id, string(text[:min(len(text), 500)]))
	}
	if err != nil {
		return false, err
	}
	if failure != nil {
		slog.Warn("delivery failed", "notification", id, "attempt", attempts+1, "error", failure)
	}
	return true, tx.Commit()
}

func worker(ctx context.Context, _ kit.Config, db *sql.DB, _ []string) error {
	for ctx.Err() == nil {
		// A message being sent is finished even when the worker is asked to stop.
		sent, err := deliverOne(context.WithoutCancel(ctx), db)
		if err != nil {
			slog.Error("worker", "error", err)
		}
		if !sent {
			select {
			case <-ctx.Done():
			case <-time.After(time.Second):
			}
		}
	}
	return nil
}
