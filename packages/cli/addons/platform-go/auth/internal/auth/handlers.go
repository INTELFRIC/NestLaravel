package auth

import (
	"context"
	"encoding/base64"
	"errors"
	"log/slog"
	"math/big"
	"net/http"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgconn"

	"service/internal/kit"
)

func data(w http.ResponseWriter, status int, value any) error {
	return kit.JSON(w, status, kit.M{"data": value})
}

func message(w http.ResponseWriter, text string) error {
	return kit.JSON(w, http.StatusOK, kit.M{"message": text})
}

func email(in *kit.Input) string {
	value := strings.ToLower(in.Required("email", 255))
	if value != "" {
		if parsed, err := mail.ParseAddress(value); err != nil || parsed.Address != value {
			in.Invalid("email", "The email field must be a valid email address.")
		}
	}
	return value
}

func newPassword(in *kit.Input) string {
	value := in.Required("password", 200)
	if value != "" && utf8.RuneCountInString(value) < 10 {
		in.Invalid("password", "The password field must be at least 10 characters.")
	}
	return value
}

func (s *service) register(w http.ResponseWriter, r *http.Request) error {
	if !s.registration {
		return kit.Fail(http.StatusForbidden, "Registration is closed.")
	}
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	name, address, password := in.Required("name", 100), email(in), newPassword(in)
	if address != "" {
		existing, err := s.find(r.Context(), "email", address)
		if err != nil {
			return err
		}
		if existing != nil {
			in.Invalid("email", "The email has already been taken.")
		}
	}
	if err := in.Err(); err != nil {
		return err
	}
	u := &user{ID: kit.NewID(), Name: name, Email: address, Roles: []string{}}
	if _, err := s.db.ExecContext(r.Context(), `INSERT INTO users (id, name, email, password) VALUES ($1, $2, $3, $4)`, u.ID, u.Name, u.Email, hashPassword(password)); err != nil {
		var duplicate *pgconn.PgError
		if errors.As(err, &duplicate) && duplicate.Code == "23505" {
			in.Invalid("email", "The email has already been taken.")
			return in.Err()
		}
		return err
	}
	s.sendVerification(u)
	tokens, err := s.issue(r, u, "")
	if err != nil {
		return err
	}
	tokens["user"] = u.profile()
	return data(w, http.StatusCreated, tokens)
}

// Checked for unknown emails too, so response time does not reveal which accounts exist.
var dummyHash = hashPassword("not-a-password")

func (s *service) login(w http.ResponseWriter, r *http.Request) error {
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	address, password := strings.ToLower(in.Required("email", 255)), in.Required("password", 200)
	otp, recovery := in.Optional("otp", 10), in.Optional("recovery_code", 40)
	if err := in.Err(); err != nil {
		return err
	}
	ctx := r.Context()
	throttle := "login:" + address + "|" + kit.ClientIP(s.c, r)
	attempts, err := s.limit.Count(ctx, throttle)
	if err != nil {
		return err
	}
	if attempts >= 5 {
		return kit.Fail(http.StatusTooManyRequests, "Too many attempts. Try again in a minute.")
	}
	u, err := s.find(ctx, "email", address)
	if err != nil {
		return err
	}
	stored := dummyHash
	if u != nil {
		stored = u.Password
	}
	if !checkPassword(password, stored) || u == nil {
		if _, err := s.limit.Hit(ctx, throttle); err != nil {
			return err
		}
		return kit.Fail(http.StatusUnauthorized, "These credentials do not match our records.")
	}
	if u.TwoFactor {
		passed, err := s.secondFactor(ctx, u, otp, recovery)
		if err != nil {
			return err
		}
		if !passed {
			if otp != "" || recovery != "" {
				if _, err := s.limit.Hit(ctx, throttle); err != nil {
					return err
				}
			}
			return &kit.HTTPError{Status: http.StatusUnauthorized, Message: "A two-factor code is required.", Extra: kit.M{"two_factor_required": true}}
		}
	}
	if err := s.limit.Clear(ctx, throttle); err != nil {
		return err
	}
	tokens, err := s.issue(r, u, "")
	if err != nil {
		return err
	}
	tokens["user"] = u.profile()
	return data(w, http.StatusOK, tokens)
}

func (s *service) secondFactor(ctx context.Context, u *user, otp, recovery string) (bool, error) {
	if otp != "" {
		secret, err := s.decrypt(u.TotpSecret)
		if err != nil {
			return false, err
		}
		step, ok := totpMatch(secret, otp)
		if !ok {
			return false, nil
		}
		// A code is accepted once: replaying it inside its 30 seconds fails.
		return s.changed(ctx, `UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2)`, u.ID, step)
	}
	if recovery != "" {
		return s.changed(ctx, `UPDATE users SET recovery_codes = recovery_codes - $2::text WHERE id = $1 AND recovery_codes ? $2::text`, u.ID, kit.Hash(recovery))
	}
	return false, nil
}

// changed reports whether the statement updated a row.
func (s *service) changed(ctx context.Context, query string, args ...any) (bool, error) {
	result, err := s.db.ExecContext(ctx, query, args...)
	if err != nil {
		return false, err
	}
	rows, err := result.RowsAffected()
	return rows > 0, err
}

// refresh rotates: each refresh token works once. A second use means it was copied, so the whole sign-in ends.
func (s *service) refresh(w http.ResponseWriter, r *http.Request) error {
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	token := in.Required("refresh_token", 200)
	if err := in.Err(); err != nil {
		return err
	}
	ctx := r.Context()
	invalid := kit.Fail(http.StatusUnauthorized, "Invalid refresh token.")
	var id int64
	var userID, family string
	var live bool
	err = s.db.QueryRowContext(ctx, `SELECT id, user_id, family, revoked_at IS NULL AND expires_at > now() FROM refresh_tokens WHERE token_hash = $1`, kit.Hash(token)).
		Scan(&id, &userID, &family, &live)
	if err != nil || !live {
		return invalid
	}
	first, err := s.changed(ctx, `UPDATE refresh_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL`, id)
	if err != nil {
		return err
	}
	if !first {
		if err := s.revokeFamily(ctx, family); err != nil {
			return err
		}
		return invalid
	}
	u, err := s.find(ctx, "id", userID)
	if err != nil || u == nil {
		return errors.Join(err, invalid)
	}
	tokens, err := s.issue(r, u, family)
	if err != nil {
		return err
	}
	return data(w, http.StatusOK, tokens)
}

// currentUser is the signed-in user, only while their session has not been signed out.
func (s *service) currentUser(r *http.Request) (*user, error) {
	actor := kit.ActorFrom(r.Context())
	unauthenticated := kit.Fail(http.StatusUnauthorized, "Unauthenticated.")
	if !kit.IsID(actor.SessionID) || !kit.IsID(actor.UserID) {
		return nil, unauthenticated
	}
	var active bool
	if err := s.db.QueryRowContext(r.Context(), `SELECT EXISTS (SELECT 1 FROM refresh_tokens WHERE family = $1 AND revoked_at IS NULL)`, actor.SessionID).Scan(&active); err != nil {
		return nil, err
	}
	if !active {
		return nil, unauthenticated
	}
	u, err := s.find(r.Context(), "id", actor.UserID)
	if err == nil && u == nil {
		err = unauthenticated
	}
	return u, err
}

// me is also the introspection endpoint: unlike local verification it rejects signed-out sessions at once.
func (s *service) me(w http.ResponseWriter, r *http.Request) error {
	u, err := s.currentUser(r)
	if err != nil {
		return err
	}
	return data(w, http.StatusOK, u.profile())
}

// A new email address needs the password: whoever controls the address can reset the password.
func (s *service) updateProfile(w http.ResponseWriter, r *http.Request) error {
	u, err := s.currentUser(r)
	if err != nil {
		return err
	}
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	name, address, password := in.Required("name", 100), email(in), in.Optional("password", 200)
	if address != "" && address != u.Email {
		existing, err := s.find(r.Context(), "email", address)
		if err != nil {
			return err
		}
		if existing != nil {
			in.Invalid("email", "The email has already been taken.")
		}
	}
	if err := in.Err(); err != nil {
		return err
	}
	moved := address != u.Email
	if moved && !checkPassword(password, u.Password) {
		return kit.Fail(http.StatusUnprocessableEntity, "Enter your password to change the email address.")
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE users SET name = $2, email = $3, email_verified_at = CASE WHEN email = $3 THEN email_verified_at END, updated_at = now() WHERE id = $1`, u.ID, name, address); err != nil {
		var duplicate *pgconn.PgError
		if errors.As(err, &duplicate) && duplicate.Code == "23505" {
			in.Invalid("email", "The email has already been taken.")
			return in.Err()
		}
		return err
	}
	u.Name, u.Email = name, address
	if moved {
		u.Verified = false
		// Links sent to the old address stop working.
		if _, err := s.db.ExecContext(r.Context(), `DELETE FROM one_time_tokens WHERE user_id = $1`, u.ID); err != nil {
			return err
		}
		s.sendVerification(u)
	}
	return data(w, http.StatusOK, u.profile())
}

func (s *service) deleteAccount(w http.ResponseWriter, r *http.Request) error {
	u, err := s.confirmed(w, r)
	if err != nil {
		return err
	}
	// Sessions and link tokens go with the user (foreign keys cascade).
	if _, err := s.db.ExecContext(r.Context(), `DELETE FROM users WHERE id = $1`, u.ID); err != nil {
		return err
	}
	return kit.NoContent(w)
}

func (s *service) logout(w http.ResponseWriter, r *http.Request) error {
	if family := kit.ActorFrom(r.Context()).SessionID; kit.IsID(family) {
		if err := s.revokeFamily(r.Context(), family); err != nil {
			return err
		}
	}
	return kit.NoContent(w)
}

func (s *service) link(userID, purpose, page, subject, intro string, valid time.Duration, to string) {
	kit.Later(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		token, err := s.oneTime(ctx, userID, purpose, valid)
		if err == nil {
			err = kit.SendMail(to, subject, intro+"\n"+s.frontend+"/"+page+"?token="+token)
		}
		if err != nil {
			slog.Error("could not send mail", "purpose", purpose, "error", err)
		}
	})
}

func (s *service) sendVerification(u *user) {
	s.link(u.ID, "verify", "verify-email", "Verify your email", "Confirm your email address:", 24*time.Hour, u.Email)
}

func (s *service) forgotPassword(w http.ResponseWriter, r *http.Request) error {
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	address := email(in)
	if err := in.Err(); err != nil {
		return err
	}
	// Looked up after the response so that timing does not reveal whether the account exists.
	kit.Later(func() {
		u, err := s.find(context.Background(), "email", address)
		if err != nil {
			slog.Error("password reset", "error", err)
		} else if u != nil {
			s.link(u.ID, "reset", "reset-password", "Reset your password", "Reset your password (valid for 60 minutes):", time.Hour, u.Email)
		}
	})
	return message(w, "If that account exists, a reset link is on its way.")
}

var badLink = kit.Fail(http.StatusUnprocessableEntity, "This link is invalid or has expired.")

func (s *service) resetPassword(w http.ResponseWriter, r *http.Request) error {
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	token, password := in.Required("token", 200), newPassword(in)
	if err := in.Err(); err != nil {
		return err
	}
	u, err := s.redeem(r.Context(), token, "reset")
	if err != nil {
		return err
	}
	if u == nil {
		return badLink
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE users SET password = $2, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`, u.ID, hashPassword(password)); err != nil {
		return err
	}
	if err := s.revokeAll(r.Context(), u.ID, ""); err != nil {
		return err
	}
	return message(w, "Password changed. Sign in again.")
}

func (s *service) verifyEmail(w http.ResponseWriter, r *http.Request) error {
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	token := in.Required("token", 200)
	if err := in.Err(); err != nil {
		return err
	}
	u, err := s.redeem(r.Context(), token, "verify")
	if err != nil {
		return err
	}
	if u == nil {
		return badLink
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE users SET email_verified_at = now(), updated_at = now() WHERE id = $1`, u.ID); err != nil {
		return err
	}
	return message(w, "Email verified.")
}

func (s *service) resendVerification(w http.ResponseWriter, r *http.Request) error {
	u, err := s.currentUser(r)
	if err != nil {
		return err
	}
	if !u.Verified {
		s.sendVerification(u)
	}
	return message(w, "Sent if your email is not verified yet.")
}

func (s *service) changePassword(w http.ResponseWriter, r *http.Request) error {
	u, err := s.currentUser(r)
	if err != nil {
		return err
	}
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	current, password := in.Required("current_password", 200), newPassword(in)
	if err := in.Err(); err != nil {
		return err
	}
	if !checkPassword(current, u.Password) {
		return kit.Fail(http.StatusUnprocessableEntity, "The current password is wrong.")
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE users SET password = $2, updated_at = now() WHERE id = $1`, u.ID, hashPassword(password)); err != nil {
		return err
	}
	if err := s.revokeAll(r.Context(), u.ID, kit.ActorFrom(r.Context()).SessionID); err != nil {
		return err
	}
	return message(w, "Password changed.")
}

func (s *service) sessions(w http.ResponseWriter, r *http.Request) error {
	u, err := s.currentUser(r)
	if err != nil {
		return err
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT family, ip, user_agent, created_at FROM refresh_tokens
		WHERE user_id = $1 AND revoked_at IS NULL AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC`, u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	current := kit.ActorFrom(r.Context()).SessionID
	list := []kit.M{}
	for rows.Next() {
		var family, ip, agent string
		var created time.Time
		if err := rows.Scan(&family, &ip, &agent, &created); err != nil {
			return err
		}
		list = append(list, kit.M{"id": family, "ip": ip, "user_agent": agent, "last_active": created.UTC().Format("2006-01-02 15:04:05"), "current": family == current})
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return data(w, http.StatusOK, list)
}

func (s *service) revokeSession(w http.ResponseWriter, r *http.Request) error {
	u, err := s.currentUser(r)
	if err != nil {
		return err
	}
	family := r.PathValue("id")
	if !kit.IsID(family) {
		return kit.NotFound()
	}
	var owned bool
	if err := s.db.QueryRowContext(r.Context(), `SELECT EXISTS (SELECT 1 FROM refresh_tokens WHERE family = $1 AND user_id = $2)`, family, u.ID).Scan(&owned); err != nil {
		return err
	}
	if !owned {
		return kit.NotFound()
	}
	if err := s.revokeFamily(r.Context(), family); err != nil {
		return err
	}
	return kit.NoContent(w)
}

// confirmed asks for the password again, so a stolen access token is not enough to change 2FA.
func (s *service) confirmed(w http.ResponseWriter, r *http.Request) (*user, error) {
	u, err := s.currentUser(r)
	if err != nil {
		return nil, err
	}
	in, err := kit.Body(w, r)
	if err != nil {
		return nil, err
	}
	password := in.Required("password", 200)
	if err := in.Err(); err != nil {
		return nil, err
	}
	if !checkPassword(password, u.Password) {
		return nil, kit.Fail(http.StatusUnprocessableEntity, "The password is wrong.")
	}
	return u, nil
}

// Step 1: a new secret to scan. Two-factor is not active until a code from it is confirmed.
func (s *service) setupTwoFactor(w http.ResponseWriter, r *http.Request) error {
	u, err := s.confirmed(w, r)
	if err != nil {
		return err
	}
	if u.TwoFactor {
		return kit.Fail(http.StatusConflict, "Two-factor authentication is already on.")
	}
	secret := totpSecret()
	stored, err := s.encrypt(secret)
	if err != nil {
		return err
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE users SET totp_secret = $2 WHERE id = $1`, u.ID, stored); err != nil {
		return err
	}
	return data(w, http.StatusOK, kit.M{"secret": secret, "otpauth_url": otpURL(s.c.Name, u.Email, secret)})
}

func (s *service) confirmTwoFactor(w http.ResponseWriter, r *http.Request) error {
	u, err := s.currentUser(r)
	if err != nil {
		return err
	}
	in, err := kit.Body(w, r)
	if err != nil {
		return err
	}
	otp := in.Required("otp", 10)
	if err := in.Err(); err != nil {
		return err
	}
	if u.TotpSecret == "" || u.TwoFactor {
		return kit.Fail(http.StatusConflict, "Start the setup first.")
	}
	secret, err := s.decrypt(u.TotpSecret)
	if err != nil {
		return err
	}
	step, ok := totpMatch(secret, otp)
	if !ok {
		return kit.Fail(http.StatusUnprocessableEntity, "That code is not valid.")
	}
	codes := make([]string, 8)
	hashes := make([]string, 8)
	for i := range codes {
		codes[i] = kit.Random(10)
		hashes[i] = `"` + kit.Hash(codes[i]) + `"`
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE users SET totp_confirmed_at = now(), totp_last_step = $2, recovery_codes = $3, updated_at = now() WHERE id = $1`,
		u.ID, step, "["+strings.Join(hashes, ",")+"]"); err != nil {
		return err
	}
	// Shown once; only hashes are kept.
	return data(w, http.StatusOK, kit.M{"recovery_codes": codes})
}

func (s *service) disableTwoFactor(w http.ResponseWriter, r *http.Request) error {
	u, err := s.confirmed(w, r)
	if err != nil {
		return err
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE users SET totp_secret = NULL, totp_confirmed_at = NULL, totp_last_step = NULL, recovery_codes = NULL WHERE id = $1`, u.ID); err != nil {
		return err
	}
	return kit.NoContent(w)
}

func (s *service) jwks(w http.ResponseWriter, _ *http.Request) error {
	key, err := kit.PublicKey(s.c.PublicKey)
	if err != nil {
		return err
	}
	encode := base64.RawURLEncoding.EncodeToString
	return kit.JSON(w, http.StatusOK, kit.M{"keys": []kit.M{{
		"kty": "RSA", "alg": "RS256", "use": "sig", "n": encode(key.N.Bytes()), "e": encode(big.NewInt(int64(key.E)).Bytes()),
	}}})
}
