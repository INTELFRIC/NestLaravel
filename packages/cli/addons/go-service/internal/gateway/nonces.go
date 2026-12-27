package gateway

import (
	"context"
	"database/sql"
	"time"
)

// PostgresNonces stores nonces in the service database, so replicas agree on what was used.
type PostgresNonces struct{ DB *sql.DB }

func (n PostgresNonces) Use(ctx context.Context, nonce string, ttl time.Duration) (bool, error) {
	result, err := n.DB.ExecContext(ctx,
		`INSERT INTO gateway_nonces (nonce, expires_at) VALUES ($1, now() + make_interval(secs => $2)) ON CONFLICT DO NOTHING`,
		nonce, ttl.Seconds())
	if err != nil {
		return false, err
	}
	rows, err := result.RowsAffected()
	return rows == 1, err
}

// Prune deletes expired nonces until ctx ends.
func (n PostgresNonces) Prune(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_, _ = n.DB.ExecContext(ctx, `DELETE FROM gateway_nonces WHERE expires_at < now()`)
		}
	}
}
