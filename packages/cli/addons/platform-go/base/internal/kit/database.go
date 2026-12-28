package kit

import (
	"context"
	"database/sql"
	"io/fs"
	"net"
	"net/url"
	"sort"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

// DATABASE_URL, or the DB_* values that docker-compose.services.yml sets.
func databaseURL() string {
	if value := Env("DATABASE_URL", ""); value != "" {
		return value
	}
	return (&url.URL{
		Scheme: "postgres",
		User:   url.UserPassword(Env("DB_USERNAME", "app"), Env("DB_PASSWORD", "")),
		Host:   net.JoinHostPort(Env("DB_HOST", "127.0.0.1"), Env("DB_PORT", "5432")),
		Path:   "/" + Env("DB_DATABASE", "app"),
	}).String()
}

func Open(url string) (*sql.DB, error) {
	db, err := sql.Open("pgx", url)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(20)
	db.SetConnMaxIdleTime(5 * time.Minute)
	return db, nil
}

// Migrate applies new *.sql files in name order. An advisory lock makes it safe to run from several replicas.
func Migrate(ctx context.Context, db *sql.DB, files fs.FS) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(727274)`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		return err
	}
	names, err := fs.Glob(files, "migrations/*.sql")
	if err != nil {
		return err
	}
	sort.Strings(names)
	for _, name := range names {
		var done bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name = $1)`, name).Scan(&done); err != nil {
			return err
		}
		if done {
			continue
		}
		statements, err := fs.ReadFile(files, name)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, string(statements)); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO schema_migrations (name) VALUES ($1)`, name); err != nil {
			return err
		}
	}
	return tx.Commit()
}
