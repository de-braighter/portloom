package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"portloom.dev/portloom-go/examples/orders"
	"portloom.dev/portloom-go/examples/orders/generated"
	"portloom.dev/portloom-go/pkg/httpserver"
	"portloom.dev/portloom-go/pkg/runtime"
	"portloom.dev/portloom-go/pkg/spec"
	"portloom.dev/portloom-go/pkg/sqlstore"
	"portloom.dev/portloom-go/pkg/testcontrol"
	"portloom.dev/portloom-go/pkg/validator"
)

func main() {
	specPath := flag.String("spec", envOrDefault("SPEC_PATH", "../../portloom-example-orders/src/main/resources/orders.openapi.yaml"), "Path to orders.openapi.yaml")
	addr := flag.String("addr", envOrDefault("LISTEN_ADDR", "127.0.0.1:8080"), "HTTP listen address (use 0.0.0.0:8080 in containers)")
	dbDriver := flag.String("db-driver", envOrDefault("DB_DRIVER", "sqlite"), "Database driver (postgres or sqlite)")
	dbDSN := flag.String("db-dsn", envOrDefault("DB_DSN", ":memory:"), "Database DSN")
	testControlEnabled := flag.Bool("test-control", envBool("TEST_CONTROL_ENABLED", false), "Enable isolated /__portloom/* test-control server")
	testControlAddr := flag.String("test-control-host", envOrDefault("TEST_CONTROL_HOST", "127.0.0.1"), "Test-control bind host")
	testControlPort := flag.Int("test-control-port", envInt("TEST_CONTROL_PORT", 0), "Test-control port (0 = ephemeral)")
	securityEnabled := flag.Bool("security", envBool("SECURITY_ENABLED", false), "Enable RS256/HS256 Bearer JWT security")
	demoAuth := flag.Bool("demo-auth", envBool("DEMO_AUTH_ENABLED", false), "Enable static demo auth tokens when -security is enabled")
	backgroundWorker := flag.Bool("background-worker", false, "Run background outbox and timer worker (defaults to !test-control)")
	jwksURL := flag.String("jwks-url", envOrDefault("JWKS_URL", ""), "OIDC JWKS URL for RS256 JWT validation")
	hmacSecret := flag.String("hmac-secret", envOrDefault("HMAC_SECRET", ""), "Optional HS256 secret")
	customerURL := flag.String("customer-url", envOrDefault("UPSTREAM_CUSTOMER_SERVICE_URL", ""), "Base URL for customerService upstream")
	scoringURL := flag.String("scoring-url", envOrDefault("UPSTREAM_SCORING_PARTNER_URL", ""), "Base URL for scoringPartner upstream")
	corsOrigin := flag.String("cors-origin", envOrDefault("CORS_ORIGIN", "http://localhost:4200"), "Allowed CORS origin")
	flag.Parse()

	if portEnv := strings.TrimSpace(os.Getenv("PORT")); portEnv != "" && !flagVisited("addr") && strings.TrimSpace(os.Getenv("LISTEN_ADDR")) == "" {
		if host, port, err := net.SplitHostPort(portEnv); err == nil && host != "" {
			*addr = net.JoinHostPort(host, port)
		} else {
			*addr = "127.0.0.1:" + strings.TrimPrefix(portEnv, ":")
		}
	}

	runBackgroundWorker := !*testControlEnabled
	if flagVisited("background-worker") {
		runBackgroundWorker = *backgroundWorker
	} else if strings.TrimSpace(os.Getenv("BACKGROUND_WORKER_ENABLED")) != "" {
		runBackgroundWorker = envBool("BACKGROUND_WORKER_ENABLED", runBackgroundWorker)
	}

	if !*securityEnabled {
		fmt.Fprintln(os.Stderr, "PORTLOOM WARNING: security disabled (insecure demo mode) - all operations are anonymous and tenant isolation is off. Do not expose this process.")
	}

	doc, err := spec.ParseFile(*specPath)
	if err != nil {
		log.Fatalf("load spec %s: %v", *specPath, err)
	}
	report := validator.Validate(doc)
	if !report.Valid() {
		log.Fatalf("spec validation failed:\n%s", report.Format())
	}

	hooks := runtime.NewHookRegistry()
	err = generated.RegisterHooks(hooks, generated.Hooks{
		MoneyWireConverter:   orders.MoneyWireConverter{},
		OrderNotEmptyGuard:   orders.OrderNotEmptyGuard{},
		OrderApprovalDecider: orders.OrderApprovalDecider{},
	})
	if err != nil {
		log.Fatalf("register hooks: %v", err)
	}
	if err := hooks.ValidateAgainst(doc); err != nil {
		log.Fatalf("hook validation failed: %v", err)
	}

	db, dialect, err := sqlstore.OpenDB(*dbDriver, *dbDSN)
	if err != nil {
		log.Fatalf("open db (%s): %v", *dbDriver, err)
	}
	defer db.Close()

	ctx := context.Background()
	if err := sqlstore.EnsureSchema(ctx, db, doc, dialect); err != nil {
		log.Fatalf("ensure schema: %v", err)
	}

	var clock runtime.Clock = runtime.RealClock{}
	var mutableClock *runtime.MutableControlClock
	if *testControlEnabled {
		mutableClock = runtime.NewMutableControlClock()
		clock = mutableClock
	}

	persistence := make(map[string]runtime.PersistencePort)
	for _, slName := range doc.Extension.SliceOrder {
		sl := doc.Extension.Slices[slName]
		if sl.Relational != nil {
			adapter, err := sqlstore.NewPersistenceAdapter(db, dialect, doc, sl)
			if err != nil {
				log.Fatalf("build persistence adapter for %s: %v", sl.Name, err)
			}
			persistence[sl.Name] = adapter
		}
	}

	var invoker runtime.HTTPBindingInvoker
	if *customerURL != "" || *scoringURL != "" {
		upstreams := map[string]runtime.UpstreamClientConfig{
			"customerService": {BaseURL: *customerURL},
			"scoringPartner":  {BaseURL: *scoringURL},
		}
		invoker = runtime.NewNetHTTPBindingInvoker(doc, upstreams)
	} else {
		invoker = orders.NewDemoHTTPBindingInvoker()
	}

	uow := sqlstore.NewSQLUnitOfWork(db)
	outbox := sqlstore.NewSQLOutboxStore(db, dialect)
	inbox := sqlstore.NewSQLInboxStore(db, dialect, clock.Now)
	timers := sqlstore.NewSQLTimerStore(db, dialect)

	engine, err := runtime.NewEngine(doc, hooks, clock, uow, outbox, inbox, timers, invoker, persistence)
	if err != nil {
		log.Fatalf("build engine: %v", err)
	}

	if !*testControlEnabled {
		if err := orders.SeedDemoOrders(ctx, engine); err != nil {
			log.Fatalf("seed demo orders: %v", err)
		}
	}

	httpSrv, err := httpserver.NewServer(engine, httpserver.ServerConfig{
		OpenAPIPath: "/openapi.json",
		CORSOrigin:  *corsOrigin,
		Security: httpserver.SecurityConfig{
			Enabled:    *securityEnabled,
			JWKSURL:    *jwksURL,
			HMACSecret: *hmacSecret,
		},
	})
	if err != nil {
		log.Fatalf("build http server: %v", err)
	}
	orders.RegisterDemoRoutesWithSecurity(httpSrv.Mux(), httpSrv.Authenticator(), *demoAuth)

	workerCtx, stopWorker := context.WithCancel(ctx)
	var workerDone <-chan struct{}
	if runBackgroundWorker {
		workerDone = runtime.StartBackgroundWorker(workerCtx, engine, 250*time.Millisecond)
	}
	defer func() {
		stopWorker()
		if workerDone != nil {
			<-workerDone
		}
	}()

	var ctrlSrv *testcontrol.Server
	if *testControlEnabled {
		ctrlSrv = testcontrol.NewServer(engine, mutableClock, func(rCtx context.Context) error {
			return sqlstore.ResetTables(rCtx, db, doc)
		})
		if err := ctrlSrv.Start(*testControlAddr, *testControlPort); err != nil {
			log.Fatalf("start test control server: %v", err)
		}
		defer ctrlSrv.Close()
		fmt.Printf("PORTLOOM_CONTROL_URL=%s\n", ctrlSrv.BaseURL())
		_ = os.Stdout.Sync()
	}

	server := &http.Server{
		Addr:              *addr,
		Handler:           httpSrv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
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
	fmt.Printf("PORTLOOM_HTTP_URL=http://%s\n", ln.Addr().String())
	_ = os.Stdout.Sync()
	log.Printf("orders-go listening on %s (driver=%s, security=%v, testControl=%v)", ln.Addr().String(), *dbDriver, *securityEnabled, *testControlEnabled)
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

func envBool(key string, def bool) bool {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return def
	}
	return b
}

func envInt(key string, def int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}

func flagVisited(name string) bool {
	visited := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == name {
			visited = true
		}
	})
	return visited
}
