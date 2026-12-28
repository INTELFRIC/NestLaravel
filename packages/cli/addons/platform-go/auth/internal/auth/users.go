package auth

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

type user struct {
	ID, Name, Email, Password string
	Roles, RecoveryCodes      []string
	Verified, TwoFactor       bool
	TotpSecret                string
}

func (u user) profile() map[string]any {
	return map[string]any{"id": u.ID, "name": u.Name, "email": u.Email, "roles": u.Roles, "email_verified": u.Verified, "two_factor": u.TwoFactor}
}

// find returns nil when there is no such user. column is "id" or "email".
func (s *service) find(ctx context.Context, column, value string) (*user, error) {
	var u user
	var roles, codes []byte
	var secret sql.NullString
	err := s.db.QueryRowContext(ctx, `SELECT id, name, email, password, roles, recovery_codes, totp_secret,
		email_verified_at IS NOT NULL, totp_confirmed_at IS NOT NULL FROM users WHERE `+column+` = $1`, value).
		Scan(&u.ID, &u.Name, &u.Email, &u.Password, &roles, &codes, &secret, &u.Verified, &u.TwoFactor)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	u.TotpSecret = secret.String
	u.Roles = []string{}
	if err := json.Unmarshal(roles, &u.Roles); err != nil {
		return nil, err
	}
	if codes != nil {
		if err := json.Unmarshal(codes, &u.RecoveryCodes); err != nil {
			return nil, err
		}
	}
	return &u, nil
}
