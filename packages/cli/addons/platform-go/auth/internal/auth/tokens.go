package auth

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"service/internal/kit"
)

// issue makes a short-lived access token and a single-use refresh token. Only hashes are stored.
func (s *service) issue(r *http.Request, u *user, family string) (map[string]any, error) {
	if family == "" {
		family = kit.NewID()
	}
	refresh := kit.Random(64)
	agent := r.UserAgent()
	if len(agent) > 250 {
		agent = agent[:250]
	}
	_, err := s.db.ExecContext(r.Context(), `INSERT INTO refresh_tokens (user_id, family, token_hash, ip, user_agent, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
		u.ID, family, kit.Hash(refresh), kit.ClientIP(s.c, r), agent, time.Now().Add(s.refreshTTL))
	if err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	access, err := kit.Sign(kit.Claims{Issuer: s.c.Issuer, Audience: kit.Audience, Subject: u.ID, SessionID: family,
		Email: u.Email, Roles: u.Roles, IssuedAt: now, Expires: now + int64(s.accessTTL.Seconds())}, s.c.PrivateKey)
	if err != nil {
		return nil, err
	}
	return map[string]any{"token_type": "Bearer", "access_token": access, "expires_in": int(s.accessTTL.Seconds()), "refresh_token": refresh}, nil
}

func (s *service) revokeFamily(ctx context.Context, family string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE refresh_tokens SET revoked_at = now() WHERE family = $1 AND revoked_at IS NULL`, family)
	return err
}

// revokeAll signs the user out everywhere, except in the family "except".
func (s *service) revokeAll(ctx context.Context, userID, except string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND family::text <> $2`, userID, except)
	return err
}

func (s *service) oneTime(ctx context.Context, userID, purpose string, valid time.Duration) (string, error) {
	token := kit.Random(64)
	if _, err := s.db.ExecContext(ctx, `DELETE FROM one_time_tokens WHERE user_id = $1 AND purpose = $2`, userID, purpose); err != nil {
		return "", err
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO one_time_tokens (user_id, purpose, token_hash, expires_at) VALUES ($1, $2, $3, $4)`,
		userID, purpose, kit.Hash(token), time.Now().Add(valid))
	return token, err
}

// redeem spends a link token. The delete decides the winner when it is used twice at once.
func (s *service) redeem(ctx context.Context, token, purpose string) (*user, error) {
	var userID string
	var live bool
	err := s.db.QueryRowContext(ctx, `DELETE FROM one_time_tokens WHERE token_hash = $1 AND purpose = $2 RETURNING user_id, expires_at > now()`,
		kit.Hash(token), purpose).Scan(&userID, &live)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && !live) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return s.find(ctx, "id", userID)
}
