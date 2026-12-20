package spec

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseOrdersContractAndSanitize(t *testing.T) {
	specPath := filepath.Join("..", "..", "..", "portloom-example-orders", "src", "main", "resources", "orders.openapi.yaml")
	doc, err := ParseFile(specPath)
	if err != nil {
		t.Fatalf("ParseFile failed: %v", err)
	}
	if doc.Extension.Version != "1.0" {
		t.Fatalf("expected version 1.0, got %q", doc.Extension.Version)
	}
	if len(doc.Extension.Slices) != 3 {
		t.Fatalf("expected 3 slices, got %d", len(doc.Extension.Slices))
	}
	orderSlice := doc.Extension.Slices["order"]
	if orderSlice == nil || orderSlice.Relational == nil {
		t.Fatalf("expected relational order slice")
	}
	if orderSlice.Relational.Table != "orders" || orderSlice.Relational.Children["lines"].Table != "order_lines" {
		t.Fatalf("unexpected relational binding: %+v", orderSlice.Relational)
	}
	if orderSlice.Flows["evaluate"].Decide != "order-approval" {
		t.Fatalf("expected order-approval decider, got %+v", orderSlice.Flows["evaluate"])
	}
	upDoc := doc.UpstreamDocuments["customerService"]
	if upDoc == nil || upDoc.OperationsByID["getCustomer"].Path != "/customers/{id}" {
		t.Fatalf("expected upstream customerService getCustomer route, got %+v", upDoc)
	}

	sanitized, err := SanitizedJSON(doc)
	if err != nil {
		t.Fatalf("SanitizedJSON failed: %v", err)
	}
	if strings.Contains(string(sanitized), "x-portloom") {
		t.Fatalf("sanitized OpenAPI leaked x-portloom")
	}
}

func TestParseAndFormatISODuration(t *testing.T) {
	cases := []struct {
		raw  string
		want time.Duration
	}{
		{"PT1.2S", 1200 * time.Millisecond},
		{"PT24H", 24 * time.Hour},
		{"PT48H", 48 * time.Hour},
		{"PT5M", 5 * time.Minute},
		{"P2DT3H", 51 * time.Hour},
	}
	for _, tc := range cases {
		got, err := ParseISODuration(tc.raw)
		if err != nil {
			t.Fatalf("ParseISODuration(%q) error: %v", tc.raw, err)
		}
		if got != tc.want {
			t.Fatalf("ParseISODuration(%q) = %v, want %v", tc.raw, got, tc.want)
		}
	}
	if got := FormatISODuration(24 * time.Hour); got != "PT24H" {
		t.Fatalf("FormatISODuration(24h) = %q, want PT24H", got)
	}
}
