// Package auth is the service itself: change it as you like.
package auth

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"slices"
	"strings"
	"time"

	"service/internal/kit"
)

type service struct {
	c     kit.Config
	db    *sql.DB
	limit kit.Limiter

	accessTTL, refreshTTL time.Duration
	registration          bool
	frontend              string
}

// App wires the service into the shared command line.
func App(migrations fs.FS) kit.App {
	return kit.App{
		Migrations: migrations,
		Routes: func(c kit.Config, db *sql.DB, mux *http.ServeMux) {
			newService(c, db).routes(mux)
		},
		Commands: map[string]func(context.Context, kit.Config, *sql.DB, []string) error{"role": role},
	}
}

func newService(c kit.Config, db *sql.DB) *service {
	return &service{
		c: c, db: db, limit: kit.Limiter{DB: db},
		accessTTL:    time.Duration(kit.Number("ACCESS_TOKEN_MINUTES", 15)) * time.Minute,
		refreshTTL:   time.Duration(kit.Number("REFRESH_TOKEN_DAYS", 30)) * 24 * time.Hour,
		registration: kit.Env("AUTH_REGISTRATION", "true") != "false",
		frontend:     strings.TrimRight(kit.Env("APP_FRONTEND_URL", "http://localhost:3000"), "/"),
	}
}

func (s *service) routes(mux *http.ServeMux) {
	public := func(pattern string, h kit.Handler) {
		mux.Handle(pattern, kit.Serve(s.limit.Throttle(30, func(r *http.Request) string { return "auth:" + kit.ClientIP(s.c, r) }, h)))
	}
	signedIn := func(pattern string, h kit.Handler) {
		mux.Handle(pattern, kit.Serve(s.c.Token(s.limit.Throttle(60, func(r *http.Request) string {
			return "user:" + kit.ActorFrom(r.Context()).UserID
		}, h))))
	}
	mux.Handle("GET /api/.well-known/jwks.json", kit.Serve(s.jwks))
	public("POST /api/auth/register", s.register)
	public("POST /api/auth/login", s.login)
	public("POST /api/auth/refresh", s.refresh)
	public("POST /api/auth/forgot-password", s.forgotPassword)
	public("POST /api/auth/reset-password", s.resetPassword)
	public("POST /api/auth/verify-email", s.verifyEmail)
	signedIn("GET /api/auth/me", s.me)
	signedIn("PUT /api/auth/me", s.updateProfile)
	signedIn("DELETE /api/auth/me", s.deleteAccount)
	signedIn("POST /api/auth/logout", s.logout)
	signedIn("POST /api/auth/email/resend", s.resendVerification)
	signedIn("POST /api/auth/change-password", s.changePassword)
	signedIn("GET /api/auth/sessions", s.sessions)
	signedIn("DELETE /api/auth/sessions/{id}", s.revokeSession)
	signedIn("POST /api/auth/2fa/setup", s.setupTwoFactor)
	signedIn("POST /api/auth/2fa/confirm", s.confirmTwoFactor)
	signedIn("POST /api/auth/2fa/disable", s.disableTwoFactor)
}

// role grants or removes a role; it applies from the next token.
func role(ctx context.Context, _ kit.Config, db *sql.DB, args []string) error {
	remove := slices.Contains(args, "--remove")
	args = slices.DeleteFunc(args, func(a string) bool { return a == "--remove" })
	if len(args) != 2 {
		return errors.New("usage: role <email> <role> [--remove]")
	}
	var raw []byte
	email := strings.ToLower(args[0])
	if err := db.QueryRowContext(ctx, `SELECT roles FROM users WHERE email = $1`, email).Scan(&raw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("no user with email %s", email)
		}
		return err
	}
	var roles []string
	if err := json.Unmarshal(raw, &roles); err != nil {
		return err
	}
	roles = slices.DeleteFunc(roles, func(r string) bool { return r == args[1] })
	if !remove {
		roles = append(roles, args[1])
	}
	updated, err := json.Marshal(roles)
	if err != nil {
		return err
	}
	if _, err := db.ExecContext(ctx, `UPDATE users SET roles = $2, updated_at = now() WHERE email = $1`, email, string(updated)); err != nil {
		return err
	}
	fmt.Printf("%s: %s (applies from the next token)\n", email, strings.Join(roles, ", "))
	return nil
}
