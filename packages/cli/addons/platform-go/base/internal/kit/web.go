package kit

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// M is a JSON object.
type M = map[string]any

// HTTPError is an answer with a status; anything else a handler returns is a 500.
type HTTPError struct {
	Status  int
	Message string
	Errors  map[string][]string
	Extra   M
}

func (e *HTTPError) Error() string { return e.Message }

func Fail(status int, message string) error { return &HTTPError{Status: status, Message: message} }

func NotFound() error { return Fail(http.StatusNotFound, "Not found.") }

// Handler returns an error instead of writing one itself.
type Handler func(w http.ResponseWriter, r *http.Request) error

func Serve(h Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := h(w, r); err != nil {
			WriteError(w, err)
		}
	})
}

func WriteError(w http.ResponseWriter, err error) {
	var known *HTTPError
	if !errors.As(err, &known) {
		// Details stay in the log; callers only learn that it failed.
		slog.Error("request failed", "error", err)
		known = &HTTPError{Status: http.StatusInternalServerError, Message: "Server Error"}
	}
	body := M{"message": known.Message}
	if known.Errors != nil {
		body["errors"] = known.Errors
	}
	for key, value := range known.Extra {
		body[key] = value
	}
	_ = JSON(w, known.Status, body)
}

func JSON(w http.ResponseWriter, status int, body any) error {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	return json.NewEncoder(w).Encode(body)
}

func NoContent(w http.ResponseWriter) error {
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// Input is a decoded request body with the validation errors collected while reading it.
type Input struct {
	values M
	errors map[string][]string
	first  string
}

// Body reads a JSON object (or a form) of at most 1 MB.
func Body(w http.ResponseWriter, r *http.Request) (*Input, error) {
	in := &Input{values: M{}, errors: map[string][]string{}}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") {
		if err := r.ParseForm(); err != nil {
			return nil, Fail(http.StatusBadRequest, "The request body could not be read.")
		}
		for key := range r.PostForm {
			in.values[key] = r.PostForm.Get(key)
		}
		return in, nil
	}
	var values M
	decoder := json.NewDecoder(r.Body)
	decoder.UseNumber()
	if err := decoder.Decode(&values); err != nil && err.Error() != "EOF" {
		return nil, Fail(http.StatusBadRequest, "The request body is not a JSON object.")
	}
	if values != nil {
		in.values = values
	}
	return in, nil
}

func (in *Input) Has(field string) bool {
	_, ok := in.values[field]
	return ok
}

func (in *Input) Value(field string) any { return in.values[field] }

func (in *Input) Invalid(field, message string) {
	if in.first == "" {
		in.first = message
	}
	in.errors[field] = append(in.errors[field], message)
}

// Required text of at most max characters.
func (in *Input) Required(field string, max int) string {
	value := in.Optional(field, max)
	if value == "" && len(in.errors[field]) == 0 {
		in.Invalid(field, "The "+field+" field is required.")
	}
	return value
}

// Optional text of at most max characters; "" when absent.
func (in *Input) Optional(field string, max int) string {
	raw, ok := in.values[field]
	if !ok || raw == nil {
		return ""
	}
	value, ok := raw.(string)
	if !ok {
		in.Invalid(field, "The "+field+" field must be a string.")
		return ""
	}
	if utf8.RuneCountInString(value) > max {
		in.Invalid(field, "The "+field+" field must not be greater than "+strconv.Itoa(max)+" characters.")
		return ""
	}
	return value
}

func (in *Input) Err() error {
	if len(in.errors) == 0 {
		return nil
	}
	return &HTTPError{Status: http.StatusUnprocessableEntity, Message: in.first, Errors: in.errors}
}

// ClientIP is the peer address, or the forwarded one behind a trusted proxy.
func ClientIP(c Config, r *http.Request) string {
	if c.TrustProxy {
		if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
			parts := strings.Split(forwarded, ",")
			return strings.TrimSpace(parts[len(parts)-1])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// Limiter counts attempts in the database, so every replica sees the same numbers.
type Limiter struct{ DB *sql.DB }

// Hit counts one attempt in a one-minute window and returns the total.
func (l Limiter) Hit(ctx context.Context, key string) (count int, err error) {
	err = l.DB.QueryRowContext(ctx, `INSERT INTO rate_limits AS r (key, hits, expires_at) VALUES ($1, 1, now() + interval '1 minute')
		ON CONFLICT (key) DO UPDATE SET
			hits = CASE WHEN r.expires_at < now() THEN 1 ELSE r.hits + 1 END,
			expires_at = CASE WHEN r.expires_at < now() THEN now() + interval '1 minute' ELSE r.expires_at END
		RETURNING hits`, key).Scan(&count)
	return count, err
}

func (l Limiter) Count(ctx context.Context, key string) (count int, err error) {
	err = l.DB.QueryRowContext(ctx, `SELECT hits FROM rate_limits WHERE key = $1 AND expires_at > now()`, key).Scan(&count)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return count, err
}

func (l Limiter) Clear(ctx context.Context, key string) error {
	_, err := l.DB.ExecContext(ctx, `DELETE FROM rate_limits WHERE key = $1`, key)
	return err
}

// Throttle allows max requests a minute for each key.
func (l Limiter) Throttle(max int, key func(*http.Request) string, next Handler) Handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		hits, err := l.Hit(r.Context(), key(r))
		if err != nil {
			return err
		}
		if hits > max {
			w.Header().Set("Retry-After", "60")
			return Fail(http.StatusTooManyRequests, "Too Many Attempts.")
		}
		return next(w, r)
	}
}

// Prune drops expired counters until ctx ends.
func (l Limiter) Prune(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_, _ = l.DB.ExecContext(ctx, `DELETE FROM rate_limits WHERE expires_at < now()`)
		}
	}
}

// CORS answers browsers from the listed origins.
func CORS(origins []string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && slices.Contains(origins, origin) {
			header := w.Header()
			header.Set("Access-Control-Allow-Origin", origin)
			header.Add("Vary", "Origin")
			if r.Method == http.MethodOptions {
				header.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
				header.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, X-Api-Key")
				header.Set("Access-Control-Max-Age", "600")
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
