package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/httpserver"
	"portloom.dev/portloom-go/pkg/runtime"
	"portloom.dev/portloom-go/pkg/spec"
	"portloom.dev/portloom-go/pkg/sqlstore"
	"portloom.dev/portloom-go/pkg/validator"
)

//go:embed site.openapi.yaml
var embeddedSiteOpenAPI []byte

const maxFeedbackBodyBytes = 16 << 10

type ipWindowLimiter struct {
	mu      sync.Mutex
	window  time.Duration
	maxHits int
	hits    map[string][]time.Time
}

func newIPWindowLimiter(window time.Duration, maxHits int) *ipWindowLimiter {
	return &ipWindowLimiter{
		window:  window,
		maxHits: maxHits,
		hits:    make(map[string][]time.Time),
	}
}

func (l *ipWindowLimiter) allow(ip string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	cutoff := now.Add(-l.window)
	recent := l.hits[ip][:0]
	for _, ts := range l.hits[ip] {
		if ts.After(cutoff) {
			recent = append(recent, ts)
		}
	}
	if len(recent) >= l.maxHits {
		l.hits[ip] = recent
		return false
	}
	l.hits[ip] = append(recent, now)
	if len(l.hits) > 2048 {
		for k, timestamps := range l.hits {
			if len(timestamps) == 0 || timestamps[len(timestamps)-1].Before(cutoff) {
				delete(l.hits, k)
			}
		}
	}
	return true
}

func clientIP(r *http.Request) string {
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		first, _, _ := strings.Cut(xff, ",")
		if trimmed := strings.TrimSpace(first); trimmed != "" {
			return trimmed
		}
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

func buildSiteHandler(specBytes []byte, dbDriver, dbDSN, corsOrigin string) (http.Handler, *sql.DB, error) {
	doc, err := spec.ParseBytes(specBytes, ".")
	if err != nil {
		return nil, nil, fmt.Errorf("parse site spec: %w", err)
	}
	report := validator.Validate(doc)
	if !report.Valid() {
		return nil, nil, fmt.Errorf("site spec validation failed:\n%s", report.Format())
	}

	clock := runtime.RealClock{}
	hooks := runtime.NewHookRegistry()

	hooks.RegisterMutator("compute-site-summary", func(_ map[string]any) (map[string]any, error) {
		return map[string]any{
			"backendPrimitives": int64(4),
			"uiPrimitives":      int64(4),
			"e2eChecks":         int64(21),
			"traditionalLoc":    int64(4500),
			"traditionalFiles":  int64(38),
			"portloomLines":     int64(150),
			"pureFunctions":     int64(3),
			"schemasCount":      int64(4),
		}, nil
	})

	hooks.RegisterGuard("feedback-non-empty", func(aggregate map[string]any) error {
		email := strings.TrimSpace(fmt.Sprint(aggregate["email"]))
		msg := strings.TrimSpace(fmt.Sprint(aggregate["message"]))
		var violations []perrors.FieldError
		if email == "" || !strings.Contains(email, "@") || strings.HasPrefix(email, "@") || strings.HasSuffix(email, "@") {
			violations = append(violations, perrors.FieldError{
				Field:   "email",
				Message: "must be a valid email address",
			})
		}
		if len([]rune(msg)) < 10 {
			violations = append(violations, perrors.FieldError{
				Field:   "message",
				Message: "must contain at least 10 non-whitespace characters",
			})
		}
		if len(violations) > 0 {
			return perrors.ValidationError("siteFeedback", violations...)
		}
		return nil
	})

	hooks.RegisterMutator("stamp-feedback-receipt", func(aggregate map[string]any) (map[string]any, error) {
		now := clock.Now().UTC()
		var suffix [3]byte
		_, _ = rand.Read(suffix[:])
		receiptID := fmt.Sprintf("PL-%s-%s", now.Format("20060102"), strings.ToUpper(hex.EncodeToString(suffix[:])))
		aggregate["receiptId"] = receiptID
		aggregate["receivedAt"] = now.Format(time.RFC3339)
		aggregate["email"] = strings.TrimSpace(fmt.Sprint(aggregate["email"]))
		aggregate["message"] = strings.TrimSpace(fmt.Sprint(aggregate["message"]))
		return aggregate, nil
	})

	if err := hooks.ValidateAgainst(doc); err != nil {
		return nil, nil, fmt.Errorf("hook validation failed: %w", err)
	}

	if dbDriver == "sqlite" && dbDSN != ":memory:" && !strings.HasPrefix(dbDSN, "file:") {
		if dir := filepath.Dir(dbDSN); dir != "" && dir != "." {
			if mkErr := os.MkdirAll(dir, 0o750); mkErr != nil {
				return nil, nil, fmt.Errorf("create sqlite dir %s: %w", dir, mkErr)
			}
		}
	}

	db, dialect, err := sqlstore.OpenDB(dbDriver, dbDSN)
	if err != nil {
		return nil, nil, fmt.Errorf("open db (%s): %w", dbDriver, err)
	}
	if dbDriver == "sqlite" {
		_, _ = db.Exec("PRAGMA journal_mode=WAL;")
		_, _ = db.Exec("PRAGMA synchronous=NORMAL;")
		_, _ = db.Exec("PRAGMA busy_timeout=5000;")
	}

	ctx := context.Background()
	if err := sqlstore.EnsureSchema(ctx, db, doc, dialect); err != nil {
		_ = db.Close()
		return nil, nil, fmt.Errorf("ensure schema: %w", err)
	}

	persistence := make(map[string]runtime.PersistencePort)
	for _, slName := range doc.Extension.SliceOrder {
		sl := doc.Extension.Slices[slName]
		if sl.Relational != nil {
			adapter, adErr := sqlstore.NewPersistenceAdapter(db, dialect, doc, sl)
			if adErr != nil {
				_ = db.Close()
				return nil, nil, fmt.Errorf("persistence adapter %s: %w", sl.Name, adErr)
			}
			persistence[sl.Name] = adapter
		}
	}

	uow := sqlstore.NewSQLUnitOfWork(db)
	outbox := sqlstore.NewSQLOutboxStore(db, dialect)
	inbox := sqlstore.NewSQLInboxStore(db, dialect, clock.Now)
	timers := sqlstore.NewSQLTimerStore(db, dialect)

	engine, err := runtime.NewEngine(doc, hooks, clock, uow, outbox, inbox, timers, nil, persistence)
	if err != nil {
		_ = db.Close()
		return nil, nil, fmt.Errorf("build engine: %w", err)
	}

	httpSrv, err := httpserver.NewServer(engine, httpserver.ServerConfig{
		OpenAPIPath: "/api/site/openapi.json",
		CORSOrigin:  corsOrigin,
	})
	if err != nil {
		_ = db.Close()
		return nil, nil, fmt.Errorf("build http server: %w", err)
	}

	httpSrv.Mux().HandleFunc("GET /api/site/healthz", func(w http.ResponseWriter, r *http.Request) {
		if pingErr := db.PingContext(r.Context()); pingErr != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "degraded"})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "runtime": "portloom-go-sqlite"})
	})

	limiter := newIPWindowLimiter(15*time.Minute, 10)
	baseHandler := httpSrv.Handler()

	wrapped := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/site/feedback" {
			r.Body = http.MaxBytesReader(w, r.Body, maxFeedbackBodyBytes)
			if !limiter.allow(clientIP(r), time.Now()) {
				perrors.WriteProblem(w, &perrors.ProblemError{
					Status:    http.StatusTooManyRequests,
					Title:     "Too Many Requests",
					ErrorCode: "RATE_LIMIT_EXCEEDED",
					Detail:    "Please wait a few minutes before sending another feedback message.",
				})
				return
			}
		}
		baseHandler.ServeHTTP(w, r)
	})

	return wrapped, db, nil
}

func main() {
	specPath := flag.String("spec", strings.TrimSpace(os.Getenv("SPEC_PATH")), "Optional path to site.openapi.yaml (defaults to embedded contract)")
	addr := flag.String("addr", envOrDefault("LISTEN_ADDR", "127.0.0.1:8791"), "Loopback HTTP listen address")
	dbDriver := flag.String("db-driver", envOrDefault("DB_DRIVER", "sqlite"), "Database driver (sqlite or postgres)")
	dbDSN := flag.String("db-dsn", envOrDefault("DB_DSN", "site-feedback.sqlite"), "SQLite file path or database DSN")
	corsOrigin := flag.String("cors-origin", envOrDefault("CORS_ORIGIN", "https://portloom.de-braighter.cloud"), "Allowed CORS origin")
	flag.Parse()

	specBytes := embeddedSiteOpenAPI
	if *specPath != "" {
		raw, err := os.ReadFile(*specPath)
		if err != nil {
			log.Fatalf("read spec %s: %v", *specPath, err)
		}
		specBytes = raw
	}

	handler, db, err := buildSiteHandler(specBytes, *dbDriver, *dbDSN, *corsOrigin)
	if err != nil {
		log.Fatalf("initialize portloom-site-server: %v", err)
	}
	defer db.Close()

	server := &http.Server{
		Addr:              *addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutCtx)
	}()

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatalf("listen %s: %v", *addr, err)
	}
	log.Printf("portloom-site-server listening on http://%s (driver=%s, dsn=%s)", ln.Addr().String(), *dbDriver, *dbDSN)
	if err := server.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatalf("http serve: %v", err)
	}
}

func envOrDefault(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}
