package uiclient

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"testing"
)

var defaultContractsDir = func() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", "ui", "examples", "orders-ui", "contracts"))
}()

func TestLoadContractsAndDesugaring(t *testing.T) {
	bundle, err := LoadContracts(defaultContractsDir)
	if err != nil {
		t.Fatalf("LoadContracts failed: %v", err)
	}
	for _, key := range []string{"login", "help", "composer", "customersList", "customersDetail", "ordersList", "ordersDetail"} {
		if _, ok := bundle.Pages[key]; !ok {
			t.Errorf("expected desugared page %q to exist", key)
		}
	}
	if got := bundle.Pages["ordersDetail"].Route; got != "/orders/:id" {
		t.Errorf("ordersDetail route = %q, want /orders/:id", got)
	}
	if len(bundle.Operations) != 19 {
		t.Errorf("indexed operations = %d, want 19", len(bundle.Operations))
	}
	if len(bundle.Markdown) != 3 {
		t.Errorf("loaded markdown refs = %d, want 3", len(bundle.Markdown))
	}
}

func TestReturnURLSanitization(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"/orders/22222222-2222-4222-8222-222222222201", "/orders/22222222-2222-4222-8222-222222222201"},
		{"//evil.example/steal", ""},
		{"https://evil.example/steal", ""},
		{"javascript:alert(1)", ""},
		{"/\\evil.example", ""},
		{"", ""},
	}
	for _, tc := range cases {
		if got := SanitizeReturnURL(tc.in); got != tc.want {
			t.Errorf("SanitizeReturnURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestConditionRuleAndInterpolation(t *testing.T) {
	scope := DataScope{
		Data: map[string]any{
			"systemStatus": map[string]any{"maintenanceActive": true, "bannerMessage": "Demo window"},
			"activeChange": map[string]any{"id": "panel-chips", "status": "CONFLICT"},
		},
	}
	ruleTrue := &ConditionRule{Field: "systemStatus.maintenanceActive", Equals: true, HasEquals: true}
	if !EvalCondition(ruleTrue, scope) {
		t.Fatal("expected maintenanceActive == true to pass")
	}
	ruleFalse := &ConditionRule{Field: "systemStatus.maintenanceActive", Equals: false, HasEquals: true}
	if EvalCondition(ruleFalse, scope) {
		t.Fatal("expected maintenanceActive == false to fail")
	}
	got := InterpolateTemplate("change {{activeChange.id}} ({{activeChange.status}})", scope)
	if got != "change panel-chips (CONFLICT)" {
		t.Fatalf("interpolated = %q", got)
	}
}

func TestSchemaValidationAndProblemMapping(t *testing.T) {
	bundle, err := LoadContracts(defaultContractsDir)
	if err != nil {
		t.Fatal(err)
	}
	errs := ValidateObject(bundle, bundle.SchemaByName("VerifyMfaRequestDto"), map[string]any{"code": "12"})
	if len(errs["code"]) == 0 {
		t.Fatalf("expected pattern error for invalid MFA code, got %v", errs)
	}
	prob := NewProblemDetail(400, "Bad Request", "Invalid input", "VALIDATION", map[string][]string{"email": {"Invalid format"}})
	mapped := MapProblemFieldErrors(prob)
	if mapped["email"][0] != "Invalid format" {
		t.Fatalf("unexpected mapped fieldErrors: %v", mapped)
	}
}

func TestHttpTransportBearerAndETag(t *testing.T) {
	bundle, err := LoadContracts(defaultContractsDir)
	if err != nil {
		t.Fatal(err)
	}
	var gotAuth, gotIfMatch string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotIfMatch = r.Header.Get("If-Match")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", `"7"`)
		if r.Method == http.MethodGet {
			_ = json.NewEncoder(w).Encode(map[string]any{"id": DemoOrderDraft, "status": "DRAFT", "_allowedFlows": []string{"cancelOrder"}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"id": DemoOrderDraft, "status": "CANCELLED", "_allowedFlows": []string{}})
	}))
	defer srv.Close()

	tr := NewHttpTransport(srv.URL, bundle)
	if _, err := tr.Invoke(context.Background(), TransportRequest{
		OperationID: "getOrder",
		PathParams:  map[string]string{"id": DemoOrderDraft},
		Token:       "tok-123",
	}); err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer tok-123" {
		t.Fatalf("Authorization header = %q, want Bearer tok-123", gotAuth)
	}
	if _, err := tr.Invoke(context.Background(), TransportRequest{
		OperationID: "cancelOrder",
		PathParams:  map[string]string{"id": DemoOrderDraft},
		Token:       "tok-123",
	}); err != nil {
		t.Fatal(err)
	}
	if gotIfMatch != `"7"` {
		t.Fatalf("If-Match header = %q, want \"7\"", gotIfMatch)
	}
}

func TestMockTransportComposerFlow(t *testing.T) {
	bundle, err := LoadContracts(defaultContractsDir)
	if err != nil {
		t.Fatal(err)
	}
	mock := NewInMemoryMockTransport(bundle)
	rt := NewAppRuntime(bundle, mock, "en")
	rt.SetSession(&ActorSession{
		Token:  "demo",
		Scopes: []string{"orders:read", "orders:write", "orders:approve", "customers:read"},
	})
	if err := rt.Navigate("/composer/panel-chips"); err != nil {
		t.Fatal(err)
	}
	var diffBlk Block
	for _, b := range rt.Bundle.Pages["composer"].Blocks {
		if b.CustomHook == "semantic-node-diff" {
			diffBlk = b
			break
		}
	}
	if _, err := rt.ExecuteCustomAction(diffBlk, "resolveConflict", map[string]any{
		"nodeId": "app:explore", "resolution": "MERGE_IN_TEST",
	}); err != nil {
		t.Fatal(err)
	}
	ok, opID, err := rt.TriggerShortcut("Ctrl+J")
	if err != nil || !ok || opID != "judgeChangeSet" {
		t.Fatalf("TriggerShortcut(Ctrl+J) = (%v, %q, %v)", ok, opID, err)
	}
	if ok, err := rt.ExecuteAction("promoteChangeSet", rt.CurrentParams, nil, nil, ""); err != nil || !ok {
		t.Fatalf("promoteChangeSet failed: (%v, %v)", ok, err)
	}
	cs := rt.PageData["activeChange"].(map[string]any)
	if cs["status"] != "PROMOTED" {
		t.Fatalf("expected PROMOTED, got %v", cs["status"])
	}
}
