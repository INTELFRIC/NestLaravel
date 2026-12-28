package notifications

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/mail"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"service/internal/kit"
)

type service struct{ db *sql.DB }

// App wires the service into the shared command line.
func App(migrations fs.FS) kit.App {
	return kit.App{
		Migrations: migrations,
		Commands:   map[string]func(context.Context, kit.Config, *sql.DB, []string) error{"worker": worker},
		Routes: func(c kit.Config, db *sql.DB, mux *http.ServeMux) {
			s := &service{db}
			limit := kit.Limiter{DB: db}
			mine := func(pattern string, h kit.Handler) {
				mux.Handle(pattern, kit.Serve(c.Token(limit.Throttle(120, func(r *http.Request) string {
					return "user:" + kit.ActorFrom(r.Context()).UserID
				}, h))))
			}
			mux.Handle("POST /api/notifications/send", kit.Serve(c.Service(s.send)))
			mux.Handle("GET /api/notifications/{id}", kit.Serve(c.Service(s.show)))
			mine("GET /api/me/notifications", s.inbox)
			mine("POST /api/me/notifications/read-all", s.readAll)
			mine("POST /api/me/notifications/{id}/read", s.read)
			mine("GET /api/me/preferences", s.preferences)
			mine("PUT /api/me/preferences", s.updatePreferences)
		},
	}
}

type note struct {
	ID, Channel, Subject, Body, Status string
	Error                              sql.NullString
	Read                               sql.NullTime
	Created                            time.Time
}

const columns = `id, channel, subject, body, status, error, read_at, created_at`
const iso = "2006-01-02T15:04:05-07:00"

func scan(row interface{ Scan(...any) error }) (note, error) {
	var n note
	err := row.Scan(&n.ID, &n.Channel, &n.Subject, &n.Body, &n.Status, &n.Error, &n.Read, &n.Created)
	return n, err
}

func (n note) summary() kit.M {
	var read any
	if n.Read.Valid {
		read = n.Read.Time.UTC().Format(iso)
	}
	return kit.M{"id": n.ID, "channel": n.Channel, "subject": n.Subject, "body": n.Body, "status": n.Status, "read_at": read, "created_at": n.Created.UTC().Format(iso)}
}

var phone = regexp.MustCompile(`^\+[1-9]\d{6,14}$`)

type message struct {
	channels                                 []string
	userID, email, phone, subject, body, key string
	force                                    bool
}

func read(w http.ResponseWriter, r *http.Request) (message, error) {
	var m message
	in, err := kit.Body(w, r)
	if err != nil {
		return m, err
	}
	list, _ := in.Value("channels").([]any)
	if len(list) == 0 {
		in.Invalid("channels", "The channels field is required.")
	}
	for i, value := range list {
		channel, _ := value.(string)
		field := "channels." + strconv.Itoa(i)
		switch {
		case !slices.Contains(channels, channel):
			in.Invalid(field, "The selected "+field+" is invalid.")
		case slices.Contains(m.channels, channel):
			in.Invalid(field, "The "+field+" field has a duplicate value.")
		default:
			m.channels = append(m.channels, channel)
		}
	}
	m.userID, m.email, m.phone = in.Optional("user_id", 64), in.Optional("email", 255), in.Optional("phone", 20)
	require := func(channel, field, value string) {
		if value == "" && slices.Contains(m.channels, channel) {
			in.Invalid(field, "The "+field+" field is required.")
		}
	}
	require("in_app", "user_id", m.userID)
	require("email", "email", m.email)
	require("sms", "phone", m.phone)
	if parsed, err := mail.ParseAddress(m.email); m.email != "" && (err != nil || parsed.Address != m.email) {
		in.Invalid("email", "The email field must be a valid email address.")
	}
	if m.phone != "" && !phone.MatchString(m.phone) {
		in.Invalid("phone", "The phone field format is invalid.")
	}
	name := in.Optional("template", 100)
	m.subject, m.body = in.Optional("subject", 200), in.Optional("body", 10000)
	if name == "" {
		for field, value := range map[string]string{"subject": m.subject, "body": m.body} {
			if value == "" {
				in.Invalid(field, "The "+field+" field is required when template is not present.")
			}
		}
	}
	m.key = in.Optional("idempotency_key", 100)
	switch value := in.Value("force").(type) {
	case nil:
	case bool:
		m.force = value
	default:
		text, _ := value.(json.Number)
		if s, ok := value.(string); ok {
			text = json.Number(s)
		}
		if text != "0" && text != "1" {
			in.Invalid("force", "The force field must be true or false.")
		}
		m.force = text == "1"
	}
	if err := in.Err(); err != nil {
		return m, err
	}
	if name == "" {
		return m, nil
	}
	chosen, ok := templates[name]
	if !ok {
		return m, kit.Fail(http.StatusUnprocessableEntity, `Unknown template "`+name+`".`)
	}
	var replace []string
	values, _ := in.Value("data").(map[string]any)
	for key, value := range values {
		var text string
		switch v := value.(type) {
		case string:
			text = v
		case json.Number:
			text = v.String()
		case bool:
			if v {
				text = "1"
			}
		default:
			return m, kit.Fail(http.StatusUnprocessableEntity, "data."+key+" must be text or a number.")
		}
		replace = append(replace, "{{"+key+"}}", text)
	}
	replacer := strings.NewReplacer(replace...)
	m.subject, m.body = replacer.Replace(chosen.subject), replacer.Replace(chosen.body)
	return m, nil
}

func (s *service) send(w http.ResponseWriter, r *http.Request) error {
	m, err := read(w, r)
	if err != nil {
		return err
	}
	results := []kit.M{}
	for _, channel := range m.channels {
		result, err := s.queue(r.Context(), channel, m)
		if err != nil {
			return err
		}
		results = append(results, result)
	}
	return kit.JSON(w, http.StatusAccepted, kit.M{"data": results})
}

func (s *service) queue(ctx context.Context, channel string, m message) (kit.M, error) {
	// Retrying a request with the same key returns the first result instead of sending twice.
	var key any
	if m.key != "" {
		key = m.key + ":" + channel
	}
	existing := func() (kit.M, error) {
		var id, status string
		err := s.db.QueryRowContext(ctx, `SELECT id, status FROM notifications WHERE idempotency_key = $1`, key).Scan(&id, &status)
		return kit.M{"channel": channel, "id": id, "status": status}, err
	}
	if key != nil {
		if found, err := existing(); !errors.Is(err, sql.ErrNoRows) {
			return found, err
		}
	}
	if m.userID != "" && !m.force {
		var disabled bool
		if err := s.db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM preferences WHERE user_id = $1 AND channel = $2 AND NOT enabled)`, m.userID, channel).Scan(&disabled); err != nil {
			return nil, err
		}
		if disabled {
			return kit.M{"channel": channel, "id": nil, "status": "skipped"}, nil
		}
	}
	id, status := kit.NewID(), "queued"
	var recipient, user any
	switch channel {
	case "email":
		recipient = m.email
	case "sms":
		recipient = m.phone
	default:
		status = "sent"
	}
	if m.userID != "" {
		user = m.userID
	}
	result, err := s.db.ExecContext(ctx, `INSERT INTO notifications (id, user_id, channel, recipient, subject, body, status, idempotency_key, sent_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7::text = 'sent' THEN now() END) ON CONFLICT (idempotency_key) DO NOTHING`,
		id, user, channel, recipient, m.subject, m.body, status, key)
	if err != nil {
		return nil, err
	}
	if rows, err := result.RowsAffected(); err != nil || rows == 0 {
		if err != nil {
			return nil, err
		}
		return existing()
	}
	return kit.M{"channel": channel, "id": id, "status": status}, nil
}

func (s *service) find(ctx context.Context, query string, args ...any) (note, error) {
	n, err := scan(s.db.QueryRowContext(ctx, `SELECT `+columns+` FROM notifications WHERE `+query, args...))
	if errors.Is(err, sql.ErrNoRows) {
		return n, kit.NotFound()
	}
	return n, err
}

func (s *service) show(w http.ResponseWriter, r *http.Request) error {
	id := r.PathValue("id")
	if !kit.IsID(id) {
		return kit.NotFound()
	}
	n, err := s.find(r.Context(), `id = $1`, id)
	if err != nil {
		return err
	}
	body := n.summary()
	body["error"] = nil
	if n.Error.Valid {
		body["error"] = n.Error.String
	}
	return kit.JSON(w, http.StatusOK, kit.M{"data": body})
}

// The signed-in user's in-app inbox.
func (s *service) inbox(w http.ResponseWriter, r *http.Request) error {
	user := kit.ActorFrom(r.Context()).UserID
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	page = min(max(page, 1), 1_000_000)
	var total, unread int
	if err := s.db.QueryRowContext(r.Context(), `SELECT count(*), count(*) FILTER (WHERE read_at IS NULL) FROM notifications WHERE user_id = $1 AND channel = 'in_app'`, user).Scan(&total, &unread); err != nil {
		return err
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT `+columns+` FROM notifications WHERE user_id = $1 AND channel = 'in_app' ORDER BY created_at DESC, id LIMIT 25 OFFSET $2`, user, (page-1)*25)
	if err != nil {
		return err
	}
	defer rows.Close()
	list := []kit.M{}
	for rows.Next() {
		n, err := scan(rows)
		if err != nil {
			return err
		}
		list = append(list, n.summary())
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return kit.JSON(w, http.StatusOK, kit.M{"data": list, "meta": kit.M{"unread": unread, "page": page, "last_page": max(1, (total+24)/25)}})
}

func (s *service) read(w http.ResponseWriter, r *http.Request) error {
	id, user := r.PathValue("id"), kit.ActorFrom(r.Context()).UserID
	if !kit.IsID(id) {
		return kit.NotFound()
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 AND channel = 'in_app'`, id, user); err != nil {
		return err
	}
	n, err := s.find(r.Context(), `id = $1 AND user_id = $2 AND channel = 'in_app'`, id, user)
	if err != nil {
		return err
	}
	return kit.JSON(w, http.StatusOK, kit.M{"data": n.summary()})
}

func (s *service) readAll(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.db.ExecContext(r.Context(), `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL`, kit.ActorFrom(r.Context()).UserID); err != nil {
		return err
	}
	return kit.NoContent(w)
}

func (s *service) preferences(w http.ResponseWriter, r *http.Request) error {
	enabled := kit.M{}
	for _, channel := range channels {
		enabled[channel] = true
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT channel, enabled FROM preferences WHERE user_id = $1`, kit.ActorFrom(r.Context()).UserID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var channel string
		var on bool
		if err := rows.Scan(&channel, &on); err != nil {
			return err
		}
		if slices.Contains(channels, channel) {
			enabled[channel] = on
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return kit.JSON(w, http.StatusOK, kit.M{"data": enabled})
}

func (s *service) updatePreferences(w http.ResponseWriter, r *http.Request) error {
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	changes := map[string]bool{}
	for _, channel := range channels {
		if !in.Has(channel) {
			continue
		}
		switch in.Value(channel) {
		case true, "1", json.Number("1"):
			changes[channel] = true
		case false, "0", json.Number("0"):
			changes[channel] = false
		default:
			in.Invalid(channel, "The "+channel+" field must be true or false.")
		}
	}
	if err := in.Err(); err != nil {
		return err
	}
	for channel, on := range changes {
		if _, err := s.db.ExecContext(r.Context(), `INSERT INTO preferences (user_id, channel, enabled) VALUES ($1, $2, $3)
			ON CONFLICT (user_id, channel) DO UPDATE SET enabled = EXCLUDED.enabled`, kit.ActorFrom(r.Context()).UserID, channel, on); err != nil {
			return err
		}
	}
	return s.preferences(w, r)
}
