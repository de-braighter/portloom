package sqlstore

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

// Dialect encapsulates the tiny SQL differences between PostgreSQL/H2-PgServer and SQLite.
type Dialect string

const (
	DialectPostgres Dialect = "postgres"
	DialectSQLite   Dialect = "sqlite"
)

// Placeholder returns "$n" for Postgres or "?" for SQLite.
func (d Dialect) Placeholder(index int) string {
	if d == DialectPostgres {
		return fmt.Sprintf("$%d", index)
	}
	return "?"
}

// TimestampParam formats a time.Time for portable SQL binding across PostgreSQL, H2 PgServer, and SQLite.
func (d Dialect) TimestampParam(t time.Time) any {
	utc := t.UTC().Truncate(time.Microsecond)
	if d == DialectSQLite {
		return utc.Format("2006-01-02T15:04:05.000000Z")
	}
	// Text timestamp works reliably across PostgreSQL and H2 PgServer in simple protocol.
	return utc.Format("2006-01-02 15:04:05.000000")
}

// BoolParam converts bool for SQL binding.
func (d Dialect) BoolParam(b bool) any {
	if d == DialectSQLite {
		if b {
			return 1
		}
		return 0
	}
	return b
}

// ParseTimestamp reads a timestamp value returned by either pgx (time.Time / string) or SQLite (string).
func ParseTimestamp(raw any) time.Time {
	switch v := raw.(type) {
	case time.Time:
		return v.UTC()
	case string:
		for _, layout := range []string{
			time.RFC3339Nano,
			time.RFC3339,
			"2006-01-02 15:04:05.999999999-07",
			"2006-01-02 15:04:05.999999999",
			"2006-01-02 15:04:05",
		} {
			if t, err := time.Parse(layout, strings.TrimSpace(v)); err == nil {
				return t.UTC()
			}
		}
	case []byte:
		return ParseTimestamp(string(v))
	}
	return time.Unix(0, 0).UTC()
}

// ParseBool reads a boolean value returned by either pgx or SQLite.
func ParseBool(raw any) bool {
	switch v := raw.(type) {
	case bool:
		return v
	case int64:
		return v != 0
	case int:
		return v != 0
	case string:
		s := strings.ToLower(strings.TrimSpace(v))
		return s == "true" || s == "t" || s == "1"
	case []byte:
		return ParseBool(string(v))
	default:
		return false
	}
}

// OpenDB opens a CGo-free *sql.DB using either pgx/v5/stdlib (simple protocol for PostgreSQL & H2 PgServer)
// or pure-Go modernc.org/sqlite.
func OpenDB(driver, dsn string) (*sql.DB, Dialect, error) {
	switch strings.ToLower(strings.TrimSpace(driver)) {
	case "postgres", "postgresql", "pgx":
		cfg, err := pgx.ParseConfig(dsn)
		if err != nil {
			return nil, "", fmt.Errorf("parse postgres dsn: %w", err)
		}
		// QueryExecModeExec uses unnamed Parse/Bind/Execute without prepared-statement caching
		// or client-side string escaping, working cleanly on both PostgreSQL and H2 PgServer.
		cfg.DefaultQueryExecMode = pgx.QueryExecModeExec
		db := stdlib.OpenDB(*cfg)
		return db, DialectPostgres, nil
	case "sqlite", "sqlite3":
		db, err := sql.Open("sqlite", dsn)
		if err != nil {
			return nil, "", fmt.Errorf("open sqlite: %w", err)
		}
		if strings.Contains(dsn, ":memory:") || strings.Contains(dsn, "mode=memory") {
			db.SetMaxOpenConns(1)
		}
		return db, DialectSQLite, nil
	default:
		return nil, "", fmt.Errorf("unsupported db driver %q (expected postgres or sqlite)", driver)
	}
}

type txContextKey struct{}

type querier interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func activeQuerier(ctx context.Context, db *sql.DB) querier {
	if tx, ok := ctx.Value(txContextKey{}).(*sql.Tx); ok && tx != nil {
		return tx
	}
	return db
}
