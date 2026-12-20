package orders

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/httpserver"
	"portloom.dev/portloom-go/pkg/runtime"
	"portloom.dev/portloom-go/pkg/spec"
)

const (
	CustAcme     = "11111111-1111-4111-8111-111111111101"
	CustNordic   = "11111111-1111-4111-8111-111111111102"
	CustHelvetia = "11111111-1111-4111-8111-111111111103"

	OrderDraft     = "22222222-2222-4222-8222-222222222201"
	OrderSubmitted = "22222222-2222-4222-8222-222222222202"
	OrderReview    = "22222222-2222-4222-8222-222222222203"
	OrderApproved  = "22222222-2222-4222-8222-222222222204"

	ProdValve  = "33333333-3333-4333-8333-333333333301"
	ProdSensor = "33333333-3333-4333-8333-333333333302"
	ProdPump   = "33333333-3333-4333-8333-333333333303"

	DemoTenant = "88888888-8888-4888-8888-888888888801"
)

// DemoHTTPBindingInvoker provides in-memory customer and scoring responses for standalone demo mode.
type DemoHTTPBindingInvoker struct {
	customers map[string]map[string]any
}

func NewDemoHTTPBindingInvoker() *DemoHTTPBindingInvoker {
	return &DemoHTTPBindingInvoker{
		customers: map[string]map[string]any{
			CustAcme:     {"id": CustAcme, "customerNumber": "CUST-1001", "name": "Acme Industrial GmbH", "blocked": false, "autoApproveLimit": "5000.00"},
			CustNordic:   {"id": CustNordic, "customerNumber": "CUST-1002", "name": "Nordic Robotics AB", "blocked": false, "autoApproveLimit": "12500.00"},
			CustHelvetia: {"id": CustHelvetia, "customerNumber": "CUST-1003", "name": "Helvetia Precision AG", "blocked": true, "autoApproveLimit": "0.00"},
		},
	}
}

func (d *DemoHTTPBindingInvoker) Invoke(
	_ context.Context,
	sliceName, flowName string,
	_ *spec.HTTPBinding,
	_ *spec.HTTPOp,
	key string,
	requestPayload any,
	_ string,
	_ core.ExecutionContext,
) (any, bool, error) {
	if sliceName == "customer" && flowName == "read" {
		c, ok := d.customers[key]
		return c, ok, nil
	}
	if sliceName == "customer" && flowName == "search" {
		req, _ := requestPayload.(core.SearchRequest)
		matched := make([]core.Versioned, 0, len(d.customers))
		for _, c := range d.customers {
			if matchesDemoCustomer(c, req.Filters) {
				matched = append(matched, core.Versioned{Value: c})
			}
		}
		sort.Slice(matched, func(i, j int) bool {
			return fmt.Sprint(matched[i].Value["customerNumber"]) < fmt.Sprint(matched[j].Value["customerNumber"])
		})
		size := req.Size
		if size <= 0 {
			size = 20
		}
		start := req.Page * size
		if start > len(matched) {
			start = len(matched)
		}
		end := start + size
		if end > len(matched) {
			end = len(matched)
		}
		return core.SearchResponse{
			Items:         matched[start:end],
			Page:          req.Page,
			Size:          size,
			TotalElements: int64(len(matched)),
		}, true, nil
	}
	if sliceName == "scoring" && flowName == "creditCheck" {
		return map[string]any{"solvent": true}, true, nil
	}
	return nil, false, nil
}

func matchesDemoCustomer(c map[string]any, filters []core.FilterComparison) bool {
	for _, f := range filters {
		switch f.Field {
		case "name":
			if !strings.Contains(strings.ToLower(fmt.Sprint(c["name"])), strings.ToLower(fmt.Sprint(f.Value))) {
				return false
			}
		case "blocked":
			want := strings.EqualFold(fmt.Sprint(f.Value), "true")
			got, _ := c["blocked"].(bool)
			if got != want {
				return false
			}
		case "customerNumber":
			if fmt.Sprint(c["customerNumber"]) != fmt.Sprint(f.Value) {
				return false
			}
		}
	}
	return true
}

// SeedDemoOrders inserts the 4 demo orders matching OrdersApplication.java when running outside test-control mode.
func SeedDemoOrders(ctx context.Context, engine *runtime.Engine) error {
	port, ok := engine.Persistence["order"]
	if !ok {
		return nil
	}
	if _, found, err := port.ReadVersioned(ctx, OrderDraft); err != nil || found {
		return err
	}
	seeds := []map[string]any{
		{
			"id":         OrderDraft,
			"customerId": CustAcme,
			"status":     "DRAFT",
			"tenantId":   DemoTenant,
			"total":      map[string]any{"amount": "1490.00", "currency": "EUR"},
			"lines": []any{
				map[string]any{"position": int64(1), "productId": ProdValve, "quantity": int64(4)},
				map[string]any{"position": int64(2), "productId": ProdSensor, "quantity": int64(2)},
			},
		},
		{
			"id":         OrderSubmitted,
			"customerId": CustNordic,
			"status":     "SUBMITTED",
			"tenantId":   DemoTenant,
			"total":      map[string]any{"amount": "6400.00", "currency": "EUR"},
			"lines": []any{
				map[string]any{"position": int64(1), "productId": ProdPump, "quantity": int64(1)},
			},
		},
		{
			"id":         OrderReview,
			"customerId": CustHelvetia,
			"status":     "UNDER_REVIEW",
			"tenantId":   DemoTenant,
			"total":      map[string]any{"amount": "18200.00", "currency": "CHF"},
			"lines": []any{
				map[string]any{"position": int64(1), "productId": ProdPump, "quantity": int64(3)},
			},
		},
		{
			"id":         OrderApproved,
			"customerId": CustAcme,
			"status":     "APPROVED",
			"tenantId":   DemoTenant,
			"total":      map[string]any{"amount": "820.50", "currency": "EUR"},
			"lines": []any{
				map[string]any{"position": int64(1), "productId": ProdSensor, "quantity": int64(5)},
			},
		},
	}
	for _, s := range seeds {
		if _, err := port.Insert(ctx, s); err != nil {
			return err
		}
	}
	return nil
}

const maxDemoRequestBodyBytes = 1 << 20

// RegisterDemoRoutes mounts the demo auth, status, support, and composer routes in unauthenticated demo mode.
func RegisterDemoRoutes(mux *http.ServeMux) {
	RegisterDemoRoutesWithSecurity(mux, nil, true)
}

// RegisterDemoRoutesWithSecurity mounts public demo routes, composer routes (enforcing Bearer JWT + scopes
// whenever auth.Enabled() is true), and gates static demo auth tokens behind !auth.Enabled() || demoAuthEnabled.
func RegisterDemoRoutesWithSecurity(mux *http.ServeMux, auth *httpserver.Authenticator, demoAuthEnabled bool) {
	var mu sync.Mutex
	var pendingMfaEmail string
	securityEnabled := auth != nil && auth.Enabled()

	mux.HandleFunc("GET /api/public/system-status", func(w http.ResponseWriter, _ *http.Request) {
		writeDemoJSON(w, http.StatusOK, map[string]any{
			"maintenanceActive": false,
			"bannerMessage":     "Connected to Portloom Go backend.",
		})
	})

	if securityEnabled && !demoAuthEnabled {
		notFoundHandler := func(w http.ResponseWriter, r *http.Request) {
			perrors.WriteProblem(w, perrors.NotFoundError("route", r.URL.Path))
		}
		mux.HandleFunc("POST /api/auth/login", notFoundHandler)
		mux.HandleFunc("POST /api/auth/mfa/verify", notFoundHandler)
	} else {
		mux.HandleFunc("POST /api/auth/login", func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Email    string `json:"email"`
				Password string `json:"password"`
			}
			if err := decodeDemoBody("loginWithPassword", r, &req); err != nil {
				perrors.WriteProblem(w, err)
				return
			}
			email := strings.ToLower(strings.TrimSpace(req.Email))
			if email == "" || len(req.Password) < 4 {
				perrors.WriteProblem(w, &perrors.ProblemError{
					Status:    http.StatusUnauthorized,
					Title:     "Invalid Credentials",
					ErrorCode: "INVALID_CREDENTIALS",
					Detail:    "Please check your email and password.",
				})
				return
			}
			if email == "mfa@portloom.dev" {
				mu.Lock()
				pendingMfaEmail = email
				mu.Unlock()
				writeDemoJSON(w, http.StatusOK, map[string]any{
					"step":           "MFA_REQUIRED",
					"mfaChallengeId": "challenge-demo-001",
				})
				return
			}
			writeDemoJSON(w, http.StatusOK, map[string]any{
				"step":  "AUTHENTICATED",
				"token": "demo-jwt-direct",
				"actor": map[string]any{
					"userId":      "99999999-9999-4999-8999-999999999901",
					"tenantId":    DemoTenant,
					"email":       email,
					"displayName": "Alex Mercer",
					"roles":       []string{"MANAGER"},
					"scopes":      []string{"orders:read", "orders:write", "orders:approve", "customers:read"},
				},
			})
		})

		mux.HandleFunc("POST /api/auth/mfa/verify", func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Code string `json:"code"`
			}
			if err := decodeDemoBody("verifyMfaCode", r, &req); err != nil {
				perrors.WriteProblem(w, err)
				return
			}
			if req.Code != "123456" {
				perrors.WriteProblem(w, perrors.FieldValidationError("auth", "code", "Verification code must be 123456 in demo mode."))
				return
			}
			mu.Lock()
			email := pendingMfaEmail
			mu.Unlock()
			if email == "" {
				email = "mfa@portloom.dev"
			}
			writeDemoJSON(w, http.StatusOK, map[string]any{
				"token": "demo-jwt-mfa",
				"actor": map[string]any{
					"userId":      "99999999-9999-4999-8999-999999999902",
					"tenantId":    DemoTenant,
					"email":       email,
					"displayName": "Jordan Vance (MFA)",
					"roles":       []string{"MANAGER"},
					"scopes":      []string{"orders:read", "orders:write", "orders:approve", "customers:read"},
				},
			})
		})
	}

	mux.HandleFunc("POST /api/public/support-questions", func(w http.ResponseWriter, _ *http.Request) {
		suffix := strings.ToUpper(uuid.NewString()[:4])
		writeDemoJSON(w, http.StatusCreated, map[string]any{
			"ticketId":   "SUP-" + suffix,
			"receivedAt": time.Now().UTC().Format(time.RFC3339Nano),
		})
	})

	registerComposerRoutes(mux, auth)
}

func decodeDemoBody(operationID string, r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	if r.ContentLength > maxDemoRequestBodyBytes {
		return perrors.PayloadTooLargeError(maxDemoRequestBodyBytes)
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxDemoRequestBodyBytes+1))
	if err != nil {
		return perrors.FieldValidationError(operationID, "payload", "failed to read request body")
	}
	if int64(len(raw)) > maxDemoRequestBodyBytes {
		return perrors.PayloadTooLargeError(maxDemoRequestBodyBytes)
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil
	}
	if err := json.Unmarshal([]byte(trimmed), dst); err != nil {
		return perrors.FieldValidationError(operationID, "payload", "invalid JSON payload")
	}
	return nil
}

func withComposerAuth(auth *httpserver.Authenticator, operationID, scope string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if auth != nil && auth.Enabled() {
			if _, err := auth.RequireScopes(r.Context(), operationID, []string{scope}, r); err != nil {
				perrors.WriteProblem(w, err)
				return
			}
		}
		next(w, r)
	}
}

func registerComposerRoutes(mux *http.ServeMux, auth *httpserver.Authenticator) {
	var mu sync.Mutex
	changeSets := seedChangeSets()
	order := []string{"panel-chips", "lead-statement", "jacquard-base", "chip-shadow"}
	versions := map[string]int64{
		"panel-chips":    1,
		"lead-statement": 1,
		"jacquard-base":  1,
		"chip-shadow":    1,
	}

	okWithETag := func(w http.ResponseWriter, id string, cs map[string]any) {
		w.Header().Set("ETag", fmt.Sprintf(`"%d"`, versions[id]))
		writeDemoJSON(w, http.StatusOK, decorateChangeSet(cs))
	}

	mux.HandleFunc("POST /api/composer/change-sets/search", withComposerAuth(auth, "searchChangeSets", "orders:read", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		items := make([]map[string]any, 0, len(order))
		for _, id := range order {
			items = append(items, decorateChangeSet(changeSets[id]))
		}
		writeDemoJSON(w, http.StatusOK, map[string]any{
			"items":         items,
			"page":          0,
			"size":          20,
			"totalElements": len(items),
			"totalPages":    1,
			"hasNext":       false,
		})
	}))

	mux.HandleFunc("GET /api/composer/change-sets/{id}", withComposerAuth(auth, "getChangeSet", "orders:read", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		id := r.PathValue("id")
		cs, ok := changeSets[id]
		if !ok {
			perrors.WriteProblem(w, perrors.NotFoundError("ChangeSet", id))
			return
		}
		okWithETag(w, id, cs)
	}))

	mux.HandleFunc("POST /api/composer/change-sets/{id}/resolve-conflict", withComposerAuth(auth, "resolveChangeSetConflict", "orders:write", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		id := r.PathValue("id")
		cs, ok := changeSets[id]
		if !ok {
			perrors.WriteProblem(w, perrors.NotFoundError("ChangeSet", id))
			return
		}
		var body struct {
			NodeID     string `json:"nodeId"`
			Resolution string `json:"resolution"`
		}
		if err := decodeDemoBody("resolveChangeSetConflict", r, &body); err != nil {
			perrors.WriteProblem(w, err)
			return
		}
		if body.Resolution == "" {
			body.Resolution = "MERGE_IN_TEST"
		}
		nodes, _ := cs["nodes"].([]map[string]any)
		anyUnresolved := false
		for _, n := range nodes {
			if n["nodeId"] == body.NodeID {
				n["resolution"] = body.Resolution
				n["productionStatus"] = "resolved (" + strings.ReplaceAll(strings.ToLower(body.Resolution), "_", " ") + ")"
			}
			conflicted, _ := n["conflicted"].(bool)
			res, _ := n["resolution"].(string)
			if res == "" {
				res = "UNRESOLVED"
			}
			if conflicted && res == "UNRESOLVED" {
				anyUnresolved = true
			}
		}
		if anyUnresolved {
			cs["status"] = "CONFLICT"
		} else {
			cs["status"] = "OPEN"
		}
		versions[id]++
		okWithETag(w, id, cs)
	}))

	mux.HandleFunc("POST /api/composer/change-sets/{id}/judge", withComposerAuth(auth, "judgeChangeSet", "orders:write", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		id := r.PathValue("id")
		cs, ok := changeSets[id]
		if !ok {
			perrors.WriteProblem(w, perrors.NotFoundError("ChangeSet", id))
			return
		}
		if hasUnresolvedConflict(cs) {
			perrors.WriteProblem(w, &perrors.ProblemError{
				Status:    http.StatusBadRequest,
				Title:     "Domain Validation Failed",
				ErrorCode: "DOMAIN_VALIDATION_FAILED",
				Detail:    "Resolve all 3-way node conflicts before judging the gate.",
			})
			return
		}
		checks, _ := cs["gateChecks"].([]map[string]any)
		for _, c := range checks {
			if c["id"] == "dry-run" {
				c["verdict"] = "PASS"
				c["detail"] = "clean merge against production verified"
			}
		}
		cs["status"] = "READY"
		versions[id]++
		okWithETag(w, id, cs)
	}))

	mux.HandleFunc("POST /api/composer/change-sets/{id}/promote", withComposerAuth(auth, "promoteChangeSet", "orders:approve", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		id := r.PathValue("id")
		cs, ok := changeSets[id]
		if !ok {
			perrors.WriteProblem(w, perrors.NotFoundError("ChangeSet", id))
			return
		}
		if cs["status"] != "READY" {
			perrors.WriteProblem(w, &perrors.ProblemError{
				Status:    http.StatusConflict,
				Title:     "Invalid State Transition",
				ErrorCode: "INVALID_STATE_TRANSITION",
				Detail:    "Promote waits for a green gate",
			})
			return
		}
		prodRev, _ := cs["productiveRevision"].(int)
		nextProd := prodRev + 1
		nodes, _ := cs["nodes"].([]map[string]any)
		cs["productiveRevision"] = nextProd
		cs["productiveTarget"] = fmt.Sprintf("concept-map@%d", nextProd)
		cs["metaLine"] = fmt.Sprintf("%d nodes · into %d", len(nodes), nextProd)
		cs["status"] = "PROMOTED"
		versions[id]++
		okWithETag(w, id, cs)
	}))

	mux.HandleFunc("POST /api/composer/change-sets/{id}/revert", withComposerAuth(auth, "revertChangeSet", "orders:write", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		id := r.PathValue("id")
		cs, ok := changeSets[id]
		if !ok {
			perrors.WriteProblem(w, perrors.NotFoundError("ChangeSet", id))
			return
		}
		cs["status"] = "DROPPED"
		versions[id]++
		okWithETag(w, id, cs)
	}))

	mux.HandleFunc("POST /api/composer/pull-productive", withComposerAuth(auth, "pullFromProductive", "orders:write", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		synced := 0
		for _, cs := range changeSets {
			if cs["status"] == "OPEN" || cs["status"] == "CONFLICT" {
				synced++
			}
		}
		writeDemoJSON(w, http.StatusOK, map[string]any{
			"productiveRevision": 134,
			"syncedCount":        synced,
		})
	}))
}

func decorateChangeSet(raw map[string]any) map[string]any {
	out := make(map[string]any, len(raw)+2)
	for k, v := range raw {
		out[k] = v
	}
	status, _ := raw["status"].(string)
	allowed := make([]string, 0)
	blocked := make(map[string]string)
	if status != "PROMOTED" && status != "DROPPED" {
		if hasUnresolvedConflict(raw) {
			blocked["judgeChangeSet"] = "Resolve all 3-way node conflicts before judging the gate."
		} else {
			allowed = append(allowed, "judgeChangeSet")
		}
		if status == "READY" {
			allowed = append(allowed, "promoteChangeSet")
		} else {
			blocked["promoteChangeSet"] = "Promote waits for a green gate"
		}
		allowed = append(allowed, "revertChangeSet")
	}
	out["_allowedFlows"] = allowed
	out["_blockedFlows"] = blocked
	return out
}

func hasUnresolvedConflict(cs map[string]any) bool {
	nodes, _ := cs["nodes"].([]map[string]any)
	for _, n := range nodes {
		conflicted, _ := n["conflicted"].(bool)
		res, _ := n["resolution"].(string)
		if res == "" {
			res = "UNRESOLVED"
		}
		if conflicted && res == "UNRESOLVED" {
			return true
		}
	}
	return false
}

func seedChangeSets() map[string]map[string]any {
	return map[string]map[string]any{
		"panel-chips": {
			"id":                 "panel-chips",
			"status":             "CONFLICT",
			"subtitle":           "Chips in tone · sdlc:D-212",
			"metaLine":           "3 nodes · fork 128",
			"reason":             "Reason sdlc:D-212 \"Chips show their tone\"",
			"testTarget":         "concept-map-test@57",
			"productiveTarget":   "concept-map@134",
			"forkRevision":       128,
			"testRevision":       57,
			"productiveRevision": 134,
			"writeSummary":       "3 nodes, values of test 57",
			"unchangedNodes":     "skin:jacquard, markup:node-fields, app:explore",
			"promotionKey":       "promote.panel-chips.57",
			"nodes": []map[string]any{
				{"nodeId": "skin:jacquard", "nodeKind": "token role", "removedLine": "--j-ok: step(green,6)", "addedLine": "--j-ok: step(green,5)", "testSummary": "1 token updated", "productionStatus": "equal to fork", "conflicted": false},
				{"nodeId": "markup:node-fields", "nodeKind": "component", "addedLine": "class: tone-{item.tone} on chip", "testSummary": "+1 row · 0 removed", "productionStatus": "equal to fork", "conflicted": false},
				{"nodeId": "app:explore", "nodeKind": "page", "addedLine": "uses markup:node-fields for #panel", "testSummary": "slot binding updated", "productionStatus": "changed at 133 by stibos", "conflicted": true, "resolution": "UNRESOLVED", "forkValue": "#panel → node-fields-v5", "testValue": "#panel → node-fields", "productionValue": "#panel → node-fields-v5\n#head → node-head"},
			},
			"gateChecks": []map[string]any{
				{"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "vocabulary explore, context long-titles"},
				{"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "cascade, contrast 4.8:1, apps 0.10.0"},
				{"id": "dry-run", "label": "Dry run on production", "verdict": "REFUSED", "detail": "unchanged app:explore moved at 133"},
			},
		},
		"lead-statement": {
			"id":                 "lead-statement",
			"status":             "OPEN",
			"subtitle":           "Statement as lead · sdlc:I-88",
			"metaLine":           "1 node · fork 131",
			"reason":             "Reason sdlc:I-88 \"Promote lead summary typography\"",
			"testTarget":         "concept-map-test@58",
			"productiveTarget":   "concept-map@134",
			"forkRevision":       131,
			"testRevision":       58,
			"productiveRevision": 134,
			"writeSummary":       "1 node, values of test 58",
			"unchangedNodes":     "markup:lead-statement",
			"promotionKey":       "promote.lead-statement.58",
			"nodes": []map[string]any{
				{"nodeId": "markup:lead-statement", "nodeKind": "component", "addedLine": "font-size: var(--j-lead-lg)", "testSummary": "+1 row · 0 removed", "productionStatus": "equal to fork", "conflicted": false},
			},
			"gateChecks": []map[string]any{
				{"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "all suites passing"},
				{"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "contrast 5.2:1"},
				{"id": "dry-run", "label": "Dry run on production", "verdict": "PENDING", "detail": "press Ctrl+J (Judge) to verify"},
			},
		},
		"jacquard-base": {
			"id":                 "jacquard-base",
			"status":             "PROMOTED",
			"subtitle":           "One shared skin · sdlc:D-205",
			"metaLine":           "2 nodes · into 127",
			"reason":             "Reason sdlc:D-205 \"Unify jacquard base tokens\"",
			"testTarget":         "concept-map-test@51",
			"productiveTarget":   "concept-map@127",
			"forkRevision":       125,
			"testRevision":       51,
			"productiveRevision": 127,
			"writeSummary":       "2 nodes promoted into 127",
			"unchangedNodes":     "skin:jacquard, skin:tokens",
			"promotionKey":       "promote.jacquard-base.51",
			"nodes": []map[string]any{
				{"nodeId": "skin:jacquard", "nodeKind": "token role", "addedLine": "--j-surface: slate-950", "testSummary": "promoted at 127", "productionStatus": "promoted", "conflicted": false},
			},
			"gateChecks": []map[string]any{
				{"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "verified at 127"},
				{"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "clean"},
				{"id": "dry-run", "label": "Dry run on production", "verdict": "PASS", "detail": "committed as 127"},
			},
		},
		"chip-shadow": {
			"id":                 "chip-shadow",
			"status":             "DROPPED",
			"subtitle":           "Literal shadow refused",
			"metaLine":           "1 node",
			"reason":             "Dropped experiment: literal box-shadow violated token rule",
			"testTarget":         "concept-map-test@49",
			"productiveTarget":   "concept-map@134",
			"forkRevision":       124,
			"testRevision":       49,
			"productiveRevision": 134,
			"writeSummary":       "dropped (0 writes)",
			"unchangedNodes":     "skin:chip-shadow",
			"promotionKey":       "promote.chip-shadow.49",
			"nodes":              []map[string]any{},
			"gateChecks": []map[string]any{
				{"id": "rules", "label": "Rules 1 violation", "verdict": "REFUSED", "detail": "literal shadow token prohibited"},
			},
		},
	}
}

func writeDemoJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
