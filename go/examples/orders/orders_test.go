package orders

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"portloom.dev/portloom-go/examples/orders/generated"
	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/httpserver"
	"portloom.dev/portloom-go/pkg/runtime"
	"portloom.dev/portloom-go/pkg/spec"
	"portloom.dev/portloom-go/pkg/sqlstore"
	"portloom.dev/portloom-go/pkg/testcontrol"
	"portloom.dev/portloom-go/pkg/validator"
)

func TestOrdersEndToEndGoStack(t *testing.T) {
	specPath := filepath.Join("..", "..", "..", "portloom-example-orders", "src", "main", "resources", "orders.openapi.yaml")
	doc, err := spec.ParseFile(specPath)
	if err != nil {
		t.Fatalf("ParseFile: %v", err)
	}
	if rep := validator.Validate(doc); !rep.Valid() {
		t.Fatalf("spec invalid:\n%s", rep.Format())
	}

	// Fake RS256 JWKS server
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	var jwksFetches atomic.Int32
	jwksSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		jwksFetches.Add(1)
		pub := &priv.PublicKey
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]any{{
				"kty": "RSA", "use": "sig", "alg": "RS256", "kid": "k1",
				"n": base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
				"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(pub.E)).Bytes()),
			}},
		})
	}))
	defer jwksSrv.Close()

	signCustomJWT := func(kid string, claims map[string]any) string {
		h, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": kid})
		p, _ := json.Marshal(claims)
		unsigned := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(p)
		digest := sha256.Sum256([]byte(unsigned))
		sig, _ := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, digest[:])
		return unsigned + "." + base64.RawURLEncoding.EncodeToString(sig)
	}

	signJWT := func(tenantID string, scopes []string) string {
		claims := map[string]any{
			"sub":    "99999999-9999-4999-8999-999999999901",
			"userId": "99999999-9999-4999-8999-999999999901",
			"roles":  []string{"MANAGER"},
			"scopes": scopes,
			"exp":    time.Now().Add(time.Hour).Unix(),
		}
		if tenantID != "" {
			claims["tenantId"] = tenantID
		}
		return signCustomJWT("k1", claims)
	}

	// Stub upstream server (customerService fails 2x 503 then 200; scoringPartner captures Idempotency-Key)
	var custCalls atomic.Int32
	var scoringCalls atomic.Int32
	var scoringIdempKey string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/customers/") {
			if custCalls.Add(1) < 3 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"11111111-1111-4111-8111-111111111101","customerNumber":"CUST-1001","name":"Acme","blocked":false,"autoApproveLimit":"500.00"}`))
			return
		}
		if r.URL.Path == "/v2/credit-checks" {
			scoringCalls.Add(1)
			scoringIdempKey = r.Header.Get("Idempotency-Key")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"solvent":true}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer upstream.Close()

	db, dialect, err := sqlstore.OpenDB("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("OpenDB: %v", err)
	}
	defer db.Close()
	if err := sqlstore.EnsureSchema(context.Background(), db, doc, dialect); err != nil {
		t.Fatalf("EnsureSchema: %v", err)
	}

	hooks := runtime.NewHookRegistry()
	if err := generated.RegisterHooks(hooks, generated.Hooks{
		MoneyWireConverter:   MoneyWireConverter{},
		OrderNotEmptyGuard:   OrderNotEmptyGuard{},
		OrderApprovalDecider: OrderApprovalDecider{},
	}); err != nil {
		t.Fatalf("RegisterHooks: %v", err)
	}
	if err := hooks.ValidateAgainst(doc); err != nil {
		t.Fatalf("ValidateAgainst: %v", err)
	}

	clock := runtime.NewMutableControlClock()
	orderAdapter, err := sqlstore.NewPersistenceAdapter(db, dialect, doc, doc.Extension.Slices["order"])
	if err != nil {
		t.Fatalf("NewPersistenceAdapter: %v", err)
	}
	engine, err := runtime.NewEngine(
		doc, hooks, clock,
		sqlstore.NewSQLUnitOfWork(db),
		sqlstore.NewSQLOutboxStore(db, dialect),
		sqlstore.NewSQLInboxStore(db, dialect, clock.Now),
		sqlstore.NewSQLTimerStore(db, dialect),
		runtime.NewNetHTTPBindingInvoker(doc, map[string]runtime.UpstreamClientConfig{
			"customerService": {BaseURL: upstream.URL},
			"scoringPartner":  {BaseURL: upstream.URL},
		}),
		map[string]runtime.PersistencePort{"order": orderAdapter},
	)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	httpSrv, err := httpserver.NewServer(engine, httpserver.ServerConfig{
		Security: httpserver.SecurityConfig{Enabled: true, JWKSURL: jwksSrv.URL},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	RegisterDemoRoutesWithSecurity(httpSrv.Mux(), httpSrv.Authenticator(), false)
	api := httptest.NewServer(httpSrv.Handler())
	defer api.Close()

	ctrl := testcontrol.NewServer(engine, clock, func(ctx context.Context) error {
		return sqlstore.ResetTables(ctx, db, doc)
	})
	if err := ctrl.Start("127.0.0.1", 0); err != nil {
		t.Fatalf("ctrl.Start: %v", err)
	}
	defer ctrl.Close()

	tenantA := "11111111-1111-4111-8111-111111111111"
	tenantB := "22222222-2222-4222-8222-222222222222"
	tokenA := signJWT(tenantA, []string{"orders:read", "orders:write", "orders:approve", "customers:read"})
	tokenB := signJWT(tenantB, []string{"orders:read", "orders:write", "orders:approve", "customers:read"})

	doReq := func(method, url, token, ifMatch string, body any) (*http.Response, map[string]any) {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, url, r)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if ifMatch != "" {
			req.Header.Set("If-Match", ifMatch)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("http %s %s: %v", method, url, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp, out
	}

	// 1. Missing JWT -> 401
	resp, prob := doReq("GET", api.URL+"/api/orders/"+OrderDraft, "", "", nil)
	if resp.StatusCode != 401 || prob["errorCode"] != "AUTHENTICATION_REQUIRED" {
		t.Fatalf("expected 401, got %d %+v", resp.StatusCode, prob)
	}

	// 2. Empty lines fails schema minItems -> 400 DOMAIN_VALIDATION_FAILED
	resp, prob = doReq("POST", api.URL+"/api/orders", tokenA, "", map[string]any{
		"customerId": CustAcme, "amount": "1490.00", "currency": "EUR", "lines": []any{},
	})
	if resp.StatusCode != 400 || prob["errorCode"] != "DOMAIN_VALIDATION_FAILED" {
		t.Fatalf("expected 400, got %d %+v", resp.StatusCode, prob)
	}

	// 3. Create valid draft order -> 201, ETag "0", tenantId hidden, _allowedFlows populated
	resp, created := doReq("POST", api.URL+"/api/orders", tokenA, "", map[string]any{
		"customerId": CustAcme, "amount": "1490.00", "currency": "EUR",
		"lines": []any{map[string]any{"position": 1, "productId": ProdValve, "quantity": 2}},
	})
	if resp.StatusCode != 201 || resp.Header.Get("ETag") != `"0"` {
		t.Fatalf("expected 201 ETag \"0\", got %d %q %+v", resp.StatusCode, resp.Header.Get("ETag"), created)
	}
	if _, leaked := created["tenantId"]; leaked {
		t.Fatalf("wire response leaked tenantId")
	}
	orderID := created["id"].(string)

	// 4. Cross-tenant isolation -> 404
	resp, _ = doReq("GET", api.URL+"/api/orders/"+orderID, tokenB, "", nil)
	if resp.StatusCode != 404 {
		t.Fatalf("expected 404 for cross-tenant read, got %d", resp.StatusCode)
	}

	// Malformed versions must be rejected instead of bypassing optimistic locking.
	resp, prob = doReq("POST", api.URL+"/api/orders/"+orderID+"/submit", tokenA, "garbage", nil)
	if resp.StatusCode != 400 || prob["errorCode"] != "DOMAIN_VALIDATION_FAILED" {
		t.Fatalf("expected invalid If-Match 400, got %d %+v", resp.StatusCode, prob)
	}
	resp, unchanged := doReq("GET", api.URL+"/api/orders/"+orderID, tokenA, "", nil)
	if resp.Header.Get("ETag") != `"0"` || unchanged["status"] != "DRAFT" {
		t.Fatalf("invalid If-Match mutated draft: %+v", unchanged)
	}
	for _, query := range []string{"page=-1", "size=0", "size=abc"} {
		resp, prob = doReq("POST", api.URL+"/api/orders/search?"+query, tokenA, "", map[string]any{})
		if resp.StatusCode != 400 || prob["errorCode"] != "DOMAIN_VALIDATION_FAILED" {
			t.Fatalf("expected invalid paging 400 for %s, got %d %+v", query, resp.StatusCode, prob)
		}
	}
	resp, clamped := doReq("POST", api.URL+"/api/orders/search?size=101", tokenA, "", map[string]any{})
	if resp.StatusCode != 200 || clamped["size"] != float64(100) {
		t.Fatalf("expected page size clamped to 100, got %d %+v", resp.StatusCode, clamped)
	}

	// 5. Submit with stale If-Match -> 409 OPTIMISTIC_LOCK_CONFLICT
	resp, prob = doReq("POST", api.URL+"/api/orders/"+orderID+"/submit", tokenA, `"999"`, nil)
	if resp.StatusCode != 409 || prob["errorCode"] != "OPTIMISTIC_LOCK_CONFLICT" {
		t.Fatalf("expected 409 optimistic lock, got %d %+v", resp.StatusCode, prob)
	}

	// 6. Submit with matching ETag -> 200 SUBMITTED, then drain triggers async evaluate -> UNDER_REVIEW with retry & Idempotency-Key
	resp, submitted := doReq("POST", api.URL+"/api/orders/"+orderID+"/submit", tokenA, `"0"`, nil)
	if resp.StatusCode != 200 || submitted["status"] != "SUBMITTED" {
		t.Fatalf("expected 200 SUBMITTED, got %d %+v", resp.StatusCode, submitted)
	}
	resp, drained := doReq("POST", ctrl.BaseURL()+"/__portloom/channels/drain", "", "", map[string]any{})
	if resp.StatusCode != 200 {
		t.Fatalf("drain failed: %d", resp.StatusCode)
	}
	if msgs := drained["messages"].([]any); len(msgs) != 2 {
		t.Fatalf("expected 2 emitted messages, got %d: %+v", len(msgs), msgs)
	}
	if custCalls.Load() != 3 || scoringCalls.Load() != 1 || scoringIdempKey != orderID {
		t.Fatalf("unexpected upstream calls: cust=%d scoring=%d idempKey=%q", custCalls.Load(), scoringCalls.Load(), scoringIdempKey)
	}

	// 7. Advance clock PT24H -> reminder timer fires (commit:none keeps ETag "2"!)
	resp, adv := doReq("POST", ctrl.BaseURL()+"/__portloom/clock/advance", "", "", map[string]any{"duration": "PT24H"})
	if resp.StatusCode != 200 {
		t.Fatalf("advance PT24H failed: %d %+v", resp.StatusCode, adv)
	}
	resp, afterReminder := doReq("GET", api.URL+"/api/orders/"+orderID, tokenA, "", nil)
	if afterReminder["status"] != "UNDER_REVIEW" || resp.Header.Get("ETag") != `"2"` {
		t.Fatalf("expected UNDER_REVIEW ETag \"2\" after commit:none reminder, got %v %q", afterReminder["status"], resp.Header.Get("ETag"))
	}

	// 8. Cancel stops SLA expiry timer -> advance PT48H leaves order CANCELLED with 0 events
	resp, cancelled := doReq("POST", api.URL+"/api/orders/"+orderID+"/cancel", tokenA, "", nil)
	if resp.StatusCode != 200 || cancelled["status"] != "CANCELLED" {
		t.Fatalf("expected 200 CANCELLED, got %d %+v", resp.StatusCode, cancelled)
	}
	_, _ = doReq("POST", ctrl.BaseURL()+"/__portloom/channels/drain", "", "", map[string]any{})
	_, _ = doReq("POST", ctrl.BaseURL()+"/__portloom/clock/advance", "", "", map[string]any{"duration": "PT48H"})
	_, drained = doReq("POST", ctrl.BaseURL()+"/__portloom/channels/drain", "", "", map[string]any{})
	if len(drained["messages"].([]any)) != 0 {
		t.Fatalf("expected 0 emitted messages after cancelling timers, got %+v", drained["messages"])
	}
	_, afterExp := doReq("GET", api.URL+"/api/orders/"+orderID, tokenA, "", nil)
	if afterExp["status"] != "CANCELLED" {
		t.Fatalf("expected CANCELLED, got %v", afterExp["status"])
	}

	// 9. CORS exposes ETag header and Vary: Origin
	req, _ := http.NewRequest("OPTIONS", api.URL+"/api/orders", nil)
	req.Header.Set("Origin", "http://localhost:4200")
	req.Header.Set("Access-Control-Request-Method", "POST")
	optResp, _ := http.DefaultClient.Do(req)
	optResp.Body.Close()
	if optResp.Header.Get("Access-Control-Expose-Headers") != "ETag" {
		t.Fatalf("expected Access-Control-Expose-Headers: ETag, got %q", optResp.Header.Get("Access-Control-Expose-Headers"))
	}
	if !strings.Contains(optResp.Header.Get("Vary"), "Origin") {
		t.Fatalf("expected Vary: Origin, got %q", optResp.Header.Get("Vary"))
	}

	// 10. Mass-assignment / tenant spoofing blocked on POST /api/orders and mutation merge
	chosenID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	resp, spoofCreated := doReq("POST", api.URL+"/api/orders", tokenA, "", map[string]any{
		"id":         chosenID,
		"tenantId":   tenantB,
		"status":     "APPROVED",
		"version":    99,
		"customerId": CustAcme,
		"amount":     "320.00",
		"currency":   "EUR",
		"lines":      []any{map[string]any{"position": 1, "productId": ProdValve, "quantity": 1}},
	})
	if resp.StatusCode != 201 {
		t.Fatalf("expected 201 on create with ignored server-owned fields, got %d %+v", resp.StatusCode, spoofCreated)
	}
	spoofOrderID, _ := spoofCreated["id"].(string)
	if spoofOrderID == "" || spoofOrderID == chosenID {
		t.Fatalf("expected server-generated id != %q, got %q", chosenID, spoofOrderID)
	}
	if spoofCreated["status"] != "DRAFT" {
		t.Fatalf("expected status DRAFT despite spoofed APPROVED, got %v", spoofCreated["status"])
	}
	resp, readA := doReq("GET", api.URL+"/api/orders/"+spoofOrderID, tokenA, "", nil)
	if resp.StatusCode != 200 || readA["id"] != spoofOrderID {
		t.Fatalf("expected Tenant A to read order (200), got %d %+v", resp.StatusCode, readA)
	}
	resp, _ = doReq("GET", api.URL+"/api/orders/"+spoofOrderID, tokenB, "", nil)
	if resp.StatusCode != 404 {
		t.Fatalf("expected Tenant B to receive 404 on spoof-attempted order, got %d", resp.StatusCode)
	}

	// Also verify update/transition merge strips tenantId, status, id, and version
	mutRes, err := engine.ExecuteFlow(
		context.Background(),
		spec.FlowRef{Slice: "order", Flow: "cancel"},
		spoofOrderID,
		map[string]any{"id": chosenID, "tenantId": tenantB, "status": "APPROVED", "version": 77},
		nil,
		core.ExecutionContext{
			Actor:           map[string]any{"userId": "u1", "tenantId": tenantA},
			SecurityEnabled: true,
		},
	)
	if err != nil {
		t.Fatalf("ExecuteFlow cancel with extra input fields: %v", err)
	}
	if mutRes.Value["tenantId"] != tenantA || mutRes.Value["id"] != spoofOrderID || mutRes.Value["status"] != "CANCELLED" {
		t.Fatalf("mutation merge leaked server-owned fields: %+v", mutRes.Value)
	}

	// 11. Token missing tenantId claim -> 403 TENANT_CLAIM_REQUIRED
	tokenNoTenant := signJWT("", []string{"orders:read", "orders:write"})
	resp, prob = doReq("GET", api.URL+"/api/orders/"+spoofOrderID, tokenNoTenant, "", nil)
	if resp.StatusCode != 403 || prob["errorCode"] != "TENANT_CLAIM_REQUIRED" ||
		prob["type"] != "https://portloom.dev/problems/tenant-claim-required" ||
		prob["title"] != "Tenant Claim Required" {
		t.Fatalf("expected 403 TENANT_CLAIM_REQUIRED, got %d %+v", resp.StatusCode, prob)
	}
	resp, prob = doReq("POST", api.URL+"/api/orders", tokenNoTenant, "", map[string]any{
		"customerId": CustAcme, "amount": "100.00", "currency": "EUR",
		"lines": []any{map[string]any{"position": 1, "productId": ProdValve, "quantity": 1}},
	})
	if resp.StatusCode != 403 || prob["errorCode"] != "TENANT_CLAIM_REQUIRED" {
		t.Fatalf("expected 403 TENANT_CLAIM_REQUIRED on create, got %d %+v", resp.StatusCode, prob)
	}

	// Stored record with empty tenantId must not be readable or searchable when security is enabled
	emptyTenantOrderID := "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	if _, err := orderAdapter.Insert(context.Background(), map[string]any{
		"id":         emptyTenantOrderID,
		"customerId": CustAcme,
		"status":     "DRAFT",
		"tenantId":   "",
		"total":      map[string]any{"amount": "50.00", "currency": "EUR"},
		"lines":      []any{map[string]any{"position": int64(1), "productId": ProdValve, "quantity": int64(1)}},
	}); err != nil {
		t.Fatalf("insert empty-tenant order: %v", err)
	}
	resp, _ = doReq("GET", api.URL+"/api/orders/"+emptyTenantOrderID, tokenA, "", nil)
	if resp.StatusCode != 404 {
		t.Fatalf("expected 404 reading record with empty tenantId when security=true, got %d", resp.StatusCode)
	}

	// 12. Composer routes require Bearer auth and scopes when security=true (and no role/wildcard scope escalation)
	resp, prob = doReq("POST", api.URL+"/api/composer/change-sets/search", "", "", map[string]any{})
	if resp.StatusCode != 401 || prob["errorCode"] != "AUTHENTICATION_REQUIRED" {
		t.Fatalf("expected 401 on unauthenticated composer search, got %d %+v", resp.StatusCode, prob)
	}
	tokenWrongScope := signCustomJWT("k1", map[string]any{
		"sub":      "99999999-9999-4999-8999-999999999901",
		"tenantId": tenantA,
		"roles":    []string{"orders:read", "MANAGER"},
		"scopes":   []string{"customers:read", "*"},
		"exp":      time.Now().Add(time.Hour).Unix(),
	})
	resp, prob = doReq("POST", api.URL+"/api/composer/change-sets/search", tokenWrongScope, "", map[string]any{})
	if resp.StatusCode != 403 || prob["errorCode"] != "INSUFFICIENT_SCOPE" {
		t.Fatalf("expected 403 INSUFFICIENT_SCOPE without orders:read, got %d %+v", resp.StatusCode, prob)
	}
	resp, csPage := doReq("POST", api.URL+"/api/composer/change-sets/search", tokenA, "", map[string]any{})
	if resp.StatusCode != 200 || len(csPage["items"].([]any)) == 0 {
		t.Fatalf("expected 200 on authorized composer search, got %d %+v", resp.StatusCode, csPage)
	}

	// 13. Demo login/MFA disabled when security=true -> 404 problem+json; public route stays 200
	resp, prob = doReq("POST", api.URL+"/api/auth/login", "", "", map[string]any{
		"email": "admin@portloom.dev", "password": "secret",
	})
	if resp.StatusCode != 404 || !strings.HasPrefix(resp.Header.Get("Content-Type"), "application/problem+json") || prob["errorCode"] == nil {
		t.Fatalf("expected 404 problem+json on /api/auth/login when security=true, got %d ct=%q %+v",
			resp.StatusCode, resp.Header.Get("Content-Type"), prob)
	}
	resp, _ = doReq("GET", api.URL+"/api/public/system-status", "", "", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 on /api/public/system-status, got %d", resp.StatusCode)
	}

	// 14. JWT without exp claim -> 401; unknown kid triggers JWKS refetch cooldown
	tokenNoExp := signCustomJWT("k1", map[string]any{
		"sub":      "99999999-9999-4999-8999-999999999901",
		"tenantId": tenantA,
		"scopes":   []string{"orders:read"},
	})
	resp, _ = doReq("GET", api.URL+"/api/orders/"+spoofOrderID, tokenNoExp, "", nil)
	if resp.StatusCode != 401 {
		t.Fatalf("expected 401 on JWT missing exp, got %d", resp.StatusCode)
	}

	beforeFetches := jwksFetches.Load()
	for _, unknownKid := range []string{"unknown-1", "unknown-2", "unknown-3"} {
		badKidTok := signCustomJWT(unknownKid, map[string]any{
			"sub":      "99999999-9999-4999-8999-999999999901",
			"tenantId": tenantA,
			"scopes":   []string{"orders:read"},
			"exp":      time.Now().Add(time.Hour).Unix(),
		})
		resp, _ = doReq("GET", api.URL+"/api/orders/"+spoofOrderID, badKidTok, "", nil)
		if resp.StatusCode != 401 {
			t.Fatalf("expected 401 on unknown kid, got %d", resp.StatusCode)
		}
	}
	if delta := jwksFetches.Load() - beforeFetches; delta > 1 {
		t.Fatalf("expected JWKS refetch cooldown to prevent amplification (<=1 fetch), got %d fetches", delta)
	}

	// 15. Sanitized 500 error never leaks raw internal message
	st500, body500 := perrors.ToProblemMap(io.ErrUnexpectedEOF)
	if st500 != 500 || body500["detail"] != "An unexpected internal error occurred." || body500["errorCode"] != "INTERNAL_ERROR" {
		t.Fatalf("expected sanitized 500 problem map, got %d %+v", st500, body500)
	}
}

func TestBackgroundWorkerDrainsOutboxAndTimers(t *testing.T) {
	specPath := filepath.Join("..", "..", "..", "portloom-example-orders", "src", "main", "resources", "orders.openapi.yaml")
	doc, err := spec.ParseFile(specPath)
	if err != nil {
		t.Fatalf("ParseFile: %v", err)
	}
	db, dialect, err := sqlstore.OpenDB("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("OpenDB: %v", err)
	}
	defer db.Close()
	if err := sqlstore.EnsureSchema(context.Background(), db, doc, dialect); err != nil {
		t.Fatalf("EnsureSchema: %v", err)
	}
	hooks := runtime.NewHookRegistry()
	if err := generated.RegisterHooks(hooks, generated.Hooks{
		MoneyWireConverter:   MoneyWireConverter{},
		OrderNotEmptyGuard:   OrderNotEmptyGuard{},
		OrderApprovalDecider: OrderApprovalDecider{},
	}); err != nil {
		t.Fatalf("RegisterHooks: %v", err)
	}
	clock := runtime.NewMutableControlClock()
	orderAdapter, err := sqlstore.NewPersistenceAdapter(db, dialect, doc, doc.Extension.Slices["order"])
	if err != nil {
		t.Fatalf("NewPersistenceAdapter: %v", err)
	}
	engine, err := runtime.NewEngine(
		doc, hooks, clock,
		sqlstore.NewSQLUnitOfWork(db),
		sqlstore.NewSQLOutboxStore(db, dialect),
		sqlstore.NewSQLInboxStore(db, dialect, clock.Now),
		sqlstore.NewSQLTimerStore(db, dialect),
		NewDemoHTTPBindingInvoker(),
		map[string]runtime.PersistencePort{"order": orderAdapter},
	)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	workerCtx, cancel := context.WithCancel(context.Background())
	done := runtime.StartBackgroundWorker(workerCtx, engine, 20*time.Millisecond)
	defer func() {
		cancel()
		<-done
	}()

	created, err := engine.ExecuteFlow(
		context.Background(),
		spec.FlowRef{Slice: "order", Flow: "createDraft"},
		"",
		map[string]any{
			"customerId": CustAcme,
			"amount":     "6400.00",
			"currency":   "EUR",
			"lines":      []any{map[string]any{"position": int64(1), "productId": ProdPump, "quantity": int64(1)}},
		},
		nil,
		core.ExecutionContext{},
	)
	if err != nil {
		t.Fatalf("createDraft: %v", err)
	}
	orderID := created.Value["id"].(string)
	if _, err := engine.ExecuteFlow(
		context.Background(),
		spec.FlowRef{Slice: "order", Flow: "submit"},
		orderID,
		nil,
		nil,
		core.ExecutionContext{},
	); err != nil {
		t.Fatalf("submit: %v", err)
	}

	// Wait for background worker to drain order.submitted.v1 -> order.evaluate -> UNDER_REVIEW
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		readRes, err := engine.ExecuteFlow(context.Background(), spec.FlowRef{Slice: "order", Flow: "read"}, orderID, nil, nil, core.ExecutionContext{})
		if err == nil && readRes.Value["status"] == "UNDER_REVIEW" {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("background worker did not evaluate submitted order within timeout")
}
