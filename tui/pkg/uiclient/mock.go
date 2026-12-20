package uiclient

import (
	"context"
	"crypto/rand"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	DemoCustAcme     = "11111111-1111-4111-8111-111111111101"
	DemoCustNordic   = "11111111-1111-4111-8111-111111111102"
	DemoCustHelvetia = "11111111-1111-4111-8111-111111111103"
	DemoOrderDraft   = "22222222-2222-4222-8222-222222222201"
	DemoOrderSubmit  = "22222222-2222-4222-8222-222222222202"
	DemoOrderReview  = "22222222-2222-4222-8222-222222222203"
	DemoOrderApprov  = "22222222-2222-4222-8222-222222222204"
	DemoProdValve    = "33333333-3333-4333-8333-333333333301"
	DemoProdSensor   = "33333333-3333-4333-8333-333333333302"
	DemoProdPump     = "33333333-3333-4333-8333-333333333303"
)

type mockRecord struct {
	version int
	data    map[string]any
}

// InMemoryMockTransport mirrors orders-ui/src/app/mock-seed.ts deterministically in Go.
type InMemoryMockTransport struct {
	bundle            *ContractBundle
	mu                sync.Mutex
	maintenanceActive bool
	bannerMessage     string
	pendingMfaEmail   string
	customers         []*mockRecord
	orders            []*mockRecord
	changeSets        []*mockRecord
}

// NewInMemoryMockTransport seeds the in-memory twin with the exact DEMO_SEED records and FSM guards.
func NewInMemoryMockTransport(bundle *ContractBundle) *InMemoryMockTransport {
	m := &InMemoryMockTransport{
		bundle:            bundle,
		maintenanceActive: true,
		bannerMessage:     "Scheduled Browser-Twin demo window: changes stay in local memory.",
	}
	m.Reset()
	return m
}

// Name returns a concise display label for status chrome.
func (m *InMemoryMockTransport) Name() string {
	return "Mock"
}

// SetMaintenance toggles the public system status banner for ConditionRule testing or interactive demos.
func (m *InMemoryMockTransport) SetMaintenance(active bool, message string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.maintenanceActive = active
	m.bannerMessage = message
}

// Reset restores the exact DEMO_SEED records.
func (m *InMemoryMockTransport) Reset() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pendingMfaEmail = ""
	m.customers = []*mockRecord{
		{version: 1, data: map[string]any{
			"id": DemoCustAcme, "customerNumber": "CUST-1001", "name": "Acme Industrial GmbH",
			"blocked": false, "autoApproveLimit": "5000.00",
		}},
		{version: 1, data: map[string]any{
			"id": DemoCustNordic, "customerNumber": "CUST-1002", "name": "Nordic Robotics AB",
			"blocked": false, "autoApproveLimit": "12500.00",
		}},
		{version: 1, data: map[string]any{
			"id": DemoCustHelvetia, "customerNumber": "CUST-1003", "name": "Helvetia Precision AG",
			"blocked": true, "autoApproveLimit": "0.00",
		}},
	}
	m.orders = []*mockRecord{
		{version: 1, data: map[string]any{
			"id": DemoOrderDraft, "customerId": DemoCustAcme, "status": "DRAFT",
			"amount": "1490.00", "currency": "EUR",
			"lines": []any{
				map[string]any{"position": 1, "productId": DemoProdValve, "quantity": 4},
				map[string]any{"position": 2, "productId": DemoProdSensor, "quantity": 2},
			},
		}},
		{version: 1, data: map[string]any{
			"id": DemoOrderSubmit, "customerId": DemoCustNordic, "status": "SUBMITTED",
			"amount": "6400.00", "currency": "EUR",
			"lines": []any{
				map[string]any{"position": 1, "productId": DemoProdPump, "quantity": 1},
			},
		}},
		{version: 1, data: map[string]any{
			"id": DemoOrderReview, "customerId": DemoCustHelvetia, "status": "UNDER_REVIEW",
			"amount": "18200.00", "currency": "CHF",
			"lines": []any{
				map[string]any{"position": 1, "productId": DemoProdPump, "quantity": 3},
			},
		}},
		{version: 1, data: map[string]any{
			"id": DemoOrderApprov, "customerId": DemoCustAcme, "status": "APPROVED",
			"amount": "820.50", "currency": "EUR",
			"lines": []any{
				map[string]any{"position": 1, "productId": DemoProdSensor, "quantity": 5},
			},
		}},
	}
	m.changeSets = []*mockRecord{
		{version: 1, data: map[string]any{
			"id": "panel-chips", "status": "CONFLICT",
			"subtitle": "Chips in tone · sdlc:D-212", "metaLine": "3 nodes · fork 128",
			"reason":             `Reason sdlc:D-212 "Chips show their tone"`,
			"testTarget":         "concept-map-test@57",
			"productiveTarget":   "concept-map@134",
			"forkRevision":       128,
			"testRevision":       57,
			"productiveRevision": 134,
			"writeSummary":       "3 nodes, values of test 57",
			"unchangedNodes":     "skin:jacquard, markup:node-fields, app:explore",
			"promotionKey":       "promote.panel-chips.57",
			"nodes": []any{
				map[string]any{
					"nodeId": "skin:jacquard", "nodeKind": "token role",
					"removedLine": "--j-ok: step(green,6)", "addedLine": "--j-ok: step(green,5)",
					"testSummary": "1 token updated", "productionStatus": "equal to fork", "conflicted": false,
				},
				map[string]any{
					"nodeId": "markup:node-fields", "nodeKind": "component",
					"addedLine":   "class: tone-{item.tone} on chip",
					"testSummary": "+1 row · 0 removed", "productionStatus": "equal to fork", "conflicted": false,
				},
				map[string]any{
					"nodeId": "app:explore", "nodeKind": "page",
					"addedLine":   "uses markup:node-fields for #panel",
					"testSummary": "slot binding updated", "productionStatus": "changed at 133 by stibos",
					"conflicted": true, "resolution": "UNRESOLVED",
					"forkValue":       "#panel → node-fields-v5",
					"testValue":       "#panel → node-fields",
					"productionValue": "#panel → node-fields-v5\n#head → node-head",
				},
			},
			"gateChecks": []any{
				map[string]any{"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "vocabulary explore, context long-titles"},
				map[string]any{"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "cascade, contrast 4.8:1, apps 0.10.0"},
				map[string]any{"id": "dry-run", "label": "Dry run on production", "verdict": "REFUSED", "detail": "unchanged app:explore moved at 133"},
			},
		}},
		{version: 1, data: map[string]any{
			"id": "lead-statement", "status": "OPEN",
			"subtitle": "Statement as lead · sdlc:I-88", "metaLine": "1 node · fork 131",
			"reason":             `Reason sdlc:I-88 "Promote lead summary typography"`,
			"testTarget":         "concept-map-test@58",
			"productiveTarget":   "concept-map@134",
			"forkRevision":       131,
			"testRevision":       58,
			"productiveRevision": 134,
			"writeSummary":       "1 node, values of test 58",
			"unchangedNodes":     "markup:lead-statement",
			"promotionKey":       "promote.lead-statement.58",
			"nodes": []any{
				map[string]any{
					"nodeId": "markup:lead-statement", "nodeKind": "component",
					"addedLine":   "font-size: var(--j-lead-lg)",
					"testSummary": "+1 row · 0 removed", "productionStatus": "equal to fork", "conflicted": false,
				},
			},
			"gateChecks": []any{
				map[string]any{"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "all suites passing"},
				map[string]any{"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "contrast 5.2:1"},
				map[string]any{"id": "dry-run", "label": "Dry run on production", "verdict": "PENDING", "detail": "press Ctrl+J (Judge) to verify"},
			},
		}},
		{version: 1, data: map[string]any{
			"id": "jacquard-base", "status": "PROMOTED",
			"subtitle": "One shared skin · sdlc:D-205", "metaLine": "2 nodes · into 127",
			"reason":             `Reason sdlc:D-205 "Unify jacquard base tokens"`,
			"testTarget":         "concept-map-test@51",
			"productiveTarget":   "concept-map@127",
			"forkRevision":       125,
			"testRevision":       51,
			"productiveRevision": 127,
			"writeSummary":       "2 nodes promoted into 127",
			"unchangedNodes":     "skin:jacquard, skin:tokens",
			"promotionKey":       "promote.jacquard-base.51",
			"nodes": []any{
				map[string]any{
					"nodeId": "skin:jacquard", "nodeKind": "token role",
					"addedLine":   "--j-surface: slate-950",
					"testSummary": "promoted at 127", "productionStatus": "promoted", "conflicted": false,
				},
			},
			"gateChecks": []any{
				map[string]any{"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "verified at 127"},
				map[string]any{"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "clean"},
				map[string]any{"id": "dry-run", "label": "Dry run on production", "verdict": "PASS", "detail": "committed as 127"},
			},
		}},
		{version: 1, data: map[string]any{
			"id": "chip-shadow", "status": "DROPPED",
			"subtitle": "Literal shadow refused", "metaLine": "1 node",
			"reason":             "Dropped experiment: literal box-shadow violated token rule",
			"testTarget":         "concept-map-test@49",
			"productiveTarget":   "concept-map@134",
			"forkRevision":       124,
			"testRevision":       49,
			"productiveRevision": 134,
			"writeSummary":       "dropped (0 writes)",
			"unchangedNodes":     "skin:chip-shadow",
			"promotionKey":       "promote.chip-shadow.49",
			"nodes":              []any{},
			"gateChecks": []any{
				map[string]any{"id": "rules", "label": "Rules 1 violation", "verdict": "REFUSED", "detail": "literal shadow token prohibited"},
			},
		}},
	}
}

// Invoke executes an operation against the in-memory dataset with OpenAPI schema validation.
func (m *InMemoryMockTransport) Invoke(_ context.Context, req TransportRequest) (*TransportResponse, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if spec, ok := m.bundle.Operations[req.OperationID]; ok && spec.RequestSchema != nil && spec.RequestReq {
		if errs := ValidateObject(m.bundle, spec.RequestSchema, req.Body); len(errs) > 0 {
			return nil, NewProblemDetail(400, "Validation Failed", "One or more fields failed contract validation.", "VALIDATION_FAILED", errs)
		}
	}

	switch req.OperationID {
	case "getPublicSystemStatus":
		return &TransportResponse{Status: 200, Data: map[string]any{
			"maintenanceActive": m.maintenanceActive,
			"bannerMessage":     m.bannerMessage,
		}}, nil

	case "loginWithPassword":
		email := strings.ToLower(strings.TrimSpace(fmt.Sprint(req.Body["email"])))
		password := fmt.Sprint(req.Body["password"])
		if email == "" || len(password) < 4 {
			return nil, NewProblemDetail(401, "Invalid Credentials", "Please check your email and password.", "INVALID_CREDENTIALS", nil)
		}
		if email == "mfa@portloom.dev" {
			m.pendingMfaEmail = email
			return &TransportResponse{Status: 200, Data: map[string]any{
				"step": "MFA_REQUIRED", "mfaChallengeId": "challenge-demo-001",
			}}, nil
		}
		return &TransportResponse{Status: 200, Data: map[string]any{
			"step":  "AUTHENTICATED",
			"token": "demo-jwt-direct",
			"actor": map[string]any{
				"userId": "99999999-9999-4999-8999-999999999901", "tenantId": "88888888-8888-4888-8888-888888888801",
				"email": email, "displayName": "Alex Mercer",
				"roles":  []string{"MANAGER"},
				"scopes": []string{"orders:read", "orders:write", "orders:approve", "customers:read"},
			},
		}}, nil

	case "verifyMfaCode":
		if fmt.Sprint(req.Body["code"]) != "123456" {
			return nil, NewProblemDetail(400, "Invalid MFA Code", "Enter demo verification code 123456.", "INVALID_MFA_CODE", map[string][]string{
				"code": {"Verification code must be 123456 in demo mode."},
			})
		}
		email := m.pendingMfaEmail
		if email == "" {
			email = "mfa@portloom.dev"
		}
		return &TransportResponse{Status: 200, Data: map[string]any{
			"token": "demo-jwt-mfa",
			"actor": map[string]any{
				"userId": "99999999-9999-4999-8999-999999999902", "tenantId": "88888888-8888-4888-8888-888888888801",
				"email": email, "displayName": "Jordan Vance (MFA)",
				"roles":  []string{"MANAGER"},
				"scopes": []string{"orders:read", "orders:write", "orders:approve", "customers:read"},
			},
		}}, nil

	case "submitSupportQuestion":
		return &TransportResponse{Status: 201, Data: map[string]any{
			"ticketId":   fmt.Sprintf("SUP-%d", 1000+(time.Now().UnixNano()%8999)),
			"receivedAt": time.Now().UTC().Format(time.RFC3339),
		}}, nil

	case "searchCustomers":
		return pageResponse(m.customers, req.Body, func(d map[string]any) map[string]any { return CloneMap(d) }), nil

	case "getCustomer":
		rec := findRecord(m.customers, req.PathParams["id"])
		if rec == nil {
			return nil, NewProblemDetail(404, "Not Found", "Customer not found.", "NOT_FOUND", nil)
		}
		return &TransportResponse{Status: 200, Data: CloneMap(rec.data), ETag: fmt.Sprintf(`"%d"`, rec.version)}, nil

	case "searchOrders":
		return pageResponse(m.orders, req.Body, decorateOrder), nil

	case "getOrder":
		rec := findRecord(m.orders, req.PathParams["id"])
		if rec == nil {
			return nil, NewProblemDetail(404, "Not Found", "Order not found.", "NOT_FOUND", nil)
		}
		return &TransportResponse{Status: 200, Data: decorateOrder(rec.data), ETag: fmt.Sprintf(`"%d"`, rec.version)}, nil

	case "createOrderDraft":
		lines, _ := req.Body["lines"].([]any)
		if len(lines) == 0 {
			return nil, NewProblemDetail(400, "Validation Failed", "An order must contain at least one line item.", "EMPTY_ORDER", map[string][]string{
				"lines": {"An order must contain at least one line item."},
			})
		}
		rec := &mockRecord{version: 1, data: map[string]any{
			"id":         newUUIDv4(),
			"customerId": fmt.Sprint(req.Body["customerId"]),
			"amount":     fmt.Sprint(req.Body["amount"]),
			"currency":   fmt.Sprint(req.Body["currency"]),
			"status":     "DRAFT",
			"lines":      cloneValue(lines),
		}}
		m.orders = append([]*mockRecord{rec}, m.orders...)
		return &TransportResponse{Status: 201, Data: decorateOrder(rec.data), ETag: `"1"`}, nil

	case "submitOrder":
		return m.transitionOrder(req.PathParams["id"], []string{"DRAFT"}, "SUBMITTED")
	case "managerApprove":
		return m.transitionOrder(req.PathParams["id"], []string{"SUBMITTED", "UNDER_REVIEW"}, "APPROVED")
	case "cancelOrder":
		return m.transitionOrder(req.PathParams["id"], []string{"DRAFT", "SUBMITTED", "UNDER_REVIEW"}, "CANCELLED")

	case "searchChangeSets":
		return pageResponse(m.changeSets, req.Body, decorateChangeSet), nil

	case "getChangeSet":
		rec := findRecord(m.changeSets, req.PathParams["id"])
		if rec == nil {
			return nil, NewProblemDetail(404, "Not Found", "Change set not found.", "NOT_FOUND", nil)
		}
		return &TransportResponse{Status: 200, Data: decorateChangeSet(rec.data), ETag: fmt.Sprintf(`"%d"`, rec.version)}, nil

	case "resolveChangeSetConflict":
		rec := findRecord(m.changeSets, req.PathParams["id"])
		if rec == nil {
			return nil, NewProblemDetail(404, "Not Found", "Change set not found.", "NOT_FOUND", nil)
		}
		nodeID := fmt.Sprint(req.Body["nodeId"])
		resolution := fmt.Sprint(req.Body["resolution"])
		nodes, _ := rec.data["nodes"].([]any)
		for _, n := range nodes {
			nm, _ := n.(map[string]any)
			if fmt.Sprint(nm["nodeId"]) == nodeID {
				nm["resolution"] = resolution
				nm["productionStatus"] = "resolved (" + strings.ToLower(strings.ReplaceAll(resolution, "_", " ")) + ")"
			}
		}
		if hasUnresolvedConflict(rec.data) {
			rec.data["status"] = "CONFLICT"
		} else {
			rec.data["status"] = "OPEN"
		}
		rec.version++
		return &TransportResponse{Status: 200, Data: decorateChangeSet(rec.data), ETag: fmt.Sprintf(`"%d"`, rec.version)}, nil

	case "judgeChangeSet":
		rec := findRecord(m.changeSets, req.PathParams["id"])
		if rec == nil {
			return nil, NewProblemDetail(404, "Not Found", "Change set not found.", "NOT_FOUND", nil)
		}
		if hasUnresolvedConflict(rec.data) {
			return nil, NewProblemDetail(409, "Conflict", "Resolve all 3-way node conflicts before judging the gate.", "UNRESOLVED_CONFLICT", nil)
		}
		status := fmt.Sprint(rec.data["status"])
		if status == "PROMOTED" || status == "DROPPED" {
			return nil, NewProblemDetail(409, "Invalid State", "Change set is already terminal.", "TERMINAL_STATE", nil)
		}
		rec.data["status"] = "READY"
		if checks, ok := rec.data["gateChecks"].([]any); ok {
			for _, c := range checks {
				cm, _ := c.(map[string]any)
				if fmt.Sprint(cm["id"]) == "dry-run" {
					cm["verdict"] = "PASS"
					cm["detail"] = "clean merge against production verified"
				}
			}
		}
		rec.version++
		return &TransportResponse{Status: 200, Data: decorateChangeSet(rec.data), ETag: fmt.Sprintf(`"%d"`, rec.version)}, nil

	case "promoteChangeSet":
		rec := findRecord(m.changeSets, req.PathParams["id"])
		if rec == nil {
			return nil, NewProblemDetail(404, "Not Found", "Change set not found.", "NOT_FOUND", nil)
		}
		if fmt.Sprint(rec.data["status"]) != "READY" {
			return nil, NewProblemDetail(409, "Gate Refused", "Promote waits for a green gate", "GATE_NOT_READY", nil)
		}
		nextProd := 135
		if f, ok := toFloat(rec.data["productiveRevision"]); ok {
			nextProd = int(f) + 1
		}
		rec.data["status"] = "PROMOTED"
		rec.data["productiveRevision"] = nextProd
		rec.data["productiveTarget"] = fmt.Sprintf("concept-map@%d", nextProd)
		nodes, _ := rec.data["nodes"].([]any)
		rec.data["metaLine"] = fmt.Sprintf("%d nodes · into %d", len(nodes), nextProd)
		rec.version++
		return &TransportResponse{Status: 200, Data: decorateChangeSet(rec.data), ETag: fmt.Sprintf(`"%d"`, rec.version)}, nil

	case "revertChangeSet":
		rec := findRecord(m.changeSets, req.PathParams["id"])
		if rec == nil {
			return nil, NewProblemDetail(404, "Not Found", "Change set not found.", "NOT_FOUND", nil)
		}
		status := fmt.Sprint(rec.data["status"])
		if status == "PROMOTED" || status == "DROPPED" {
			return nil, NewProblemDetail(409, "Invalid State", "Change set is already terminal.", "TERMINAL_STATE", nil)
		}
		rec.data["status"] = "DROPPED"
		rec.version++
		return &TransportResponse{Status: 200, Data: decorateChangeSet(rec.data), ETag: fmt.Sprintf(`"%d"`, rec.version)}, nil

	case "pullFromProductive":
		synced := 0
		for _, r := range m.changeSets {
			st := fmt.Sprint(r.data["status"])
			if st == "OPEN" || st == "CONFLICT" {
				synced++
			}
		}
		return &TransportResponse{Status: 200, Data: map[string]any{
			"productiveRevision": 134,
			"syncedCount":        synced,
		}}, nil
	}

	return nil, NewProblemDetail(404, "Unknown Operation", fmt.Sprintf("No mock handler for %q", req.OperationID), "UNKNOWN_OPERATION", nil)
}

func (m *InMemoryMockTransport) transitionOrder(id string, allowedFrom []string, toState string) (*TransportResponse, error) {
	rec := findRecord(m.orders, id)
	if rec == nil {
		return nil, NewProblemDetail(404, "Not Found", "Order not found.", "NOT_FOUND", nil)
	}
	cur := fmt.Sprint(rec.data["status"])
	if !slices.Contains(allowedFrom, cur) {
		return nil, NewProblemDetail(409, "Invalid Transition", fmt.Sprintf("Cannot transition order from %s to %s.", cur, toState), "INVALID_TRANSITION", nil)
	}
	rec.data["status"] = toState
	rec.version++
	return &TransportResponse{Status: 200, Data: decorateOrder(rec.data), ETag: fmt.Sprintf(`"%d"`, rec.version)}, nil
}

func findRecord(rows []*mockRecord, id string) *mockRecord {
	for _, r := range rows {
		if fmt.Sprint(r.data["id"]) == id {
			return r
		}
	}
	return nil
}

func pageResponse(rows []*mockRecord, filter map[string]any, decorate func(map[string]any) map[string]any) *TransportResponse {
	items := make([]any, 0, len(rows))
	for _, r := range rows {
		if !matchesFilter(r.data, filter) {
			continue
		}
		items = append(items, decorate(r.data))
	}
	return &TransportResponse{Status: 200, Data: map[string]any{
		"items":         items,
		"page":          0,
		"size":          50,
		"totalElements": len(items),
		"totalPages":    1,
		"hasNext":       false,
	}}
}

func matchesFilter(row, filter map[string]any) bool {
	for k, fv := range filter {
		if fv == nil || fmt.Sprint(fv) == "" {
			continue
		}
		rv, ok := row[k]
		if !ok {
			return false
		}
		if k == "name" {
			if !strings.Contains(strings.ToLower(fmt.Sprint(rv)), strings.ToLower(fmt.Sprint(fv))) {
				return false
			}
			continue
		}
		if !valuesEqual(rv, fv) {
			return false
		}
	}
	return true
}

func decorateOrder(raw map[string]any) map[string]any {
	d := CloneMap(raw)
	status := fmt.Sprint(d["status"])
	allowed := []string{}
	blocked := map[string]string{}
	switch status {
	case "DRAFT":
		allowed = []string{"submitOrder", "cancelOrder"}
	case "SUBMITTED", "UNDER_REVIEW":
		allowed = []string{"managerApprove", "cancelOrder"}
	}
	d["_allowedFlows"] = allowed
	d["_blockedFlows"] = blocked
	return d
}

func decorateChangeSet(raw map[string]any) map[string]any {
	d := CloneMap(raw)
	status := fmt.Sprint(d["status"])
	allowed := []string{}
	blocked := map[string]string{}
	switch status {
	case "CONFLICT":
		allowed = []string{"revertChangeSet"}
		blocked["judgeChangeSet"] = "Resolve all 3-way node conflicts before judging the gate."
		blocked["promoteChangeSet"] = "Promote waits for a green gate"
	case "OPEN":
		allowed = []string{"judgeChangeSet", "revertChangeSet"}
		blocked["promoteChangeSet"] = "Promote waits for a green gate"
	case "READY":
		allowed = []string{"judgeChangeSet", "promoteChangeSet", "revertChangeSet"}
	}
	d["_allowedFlows"] = allowed
	d["_blockedFlows"] = blocked
	return d
}

func hasUnresolvedConflict(data map[string]any) bool {
	nodes, _ := data["nodes"].([]any)
	for _, n := range nodes {
		nm, _ := n.(map[string]any)
		conflicted, _ := nm["conflicted"].(bool)
		res := fmt.Sprint(nm["resolution"])
		if conflicted && (res == "" || res == "<nil>" || res == "UNRESOLVED") {
			return true
		}
	}
	return false
}

func newUUIDv4() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
