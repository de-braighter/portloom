package validator

import (
	"path/filepath"
	"strings"
	"testing"

	"portloom.dev/portloom-go/pkg/spec"
)

func TestValidateOrdersContract(t *testing.T) {
	specPath := filepath.Join("..", "..", "..", "portloom-example-orders", "src", "main", "resources", "orders.openapi.yaml")
	doc, err := spec.ParseFile(specPath)
	if err != nil {
		t.Fatalf("ParseFile failed: %v", err)
	}
	report := Validate(doc)
	if !report.Valid() {
		t.Fatalf("expected valid orders contract, got:\n%s", report.Format())
	}
}

func TestValidateDetectsUnreachableAndNonIdempotentRetry(t *testing.T) {
	yamlSrc := `
openapi: 3.1.0
info: { title: Bad, version: "1.0" }
x-portloom:
  version: "1.0"
  upstreams:
    pay:
      resilience: { timeout: PT1S, retry: { maxAttempts: 3 } }
  slices:
    payment:
      model: { fromSchema: PayDto }
      binding:
        http:
          upstream: pay
          ops:
            charge: { method: POST, path: /charge }
    item:
      model: { fromSchema: ItemDto }
      state:
        field: status
        initial: NEW
        terminal: [DONE]
      flows:
        create:
          outcome: { toState: NEW, commit: insert }
        orphan:
          when: { stateIn: [GHOST] }
          outcome: { toState: DONE, commit: update }
components:
  schemas:
    PayDto: { type: object, properties: { id: { type: string } } }
    ItemDto:
      type: object
      properties:
        id: { type: string }
        status: { type: string }
        secret: { $ref: "#/x-portloom/types/Internal" }
`
	doc, err := spec.ParseBytes([]byte(yamlSrc), "")
	if err != nil {
		t.Fatalf("ParseBytes failed: %v", err)
	}
	report := Validate(doc)
	if report.Valid() {
		t.Fatalf("expected validation failures")
	}
	formatted := report.Format()
	for _, want := range []string{
		"INV2_FSM_UNREACHABLE_STATE",
		"INV2_FSM_DEAD_END_STATE",
		"INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY",
		"INV6_PUBLIC_SCHEMA_LEAK",
	} {
		if !strings.Contains(formatted, want) {
			t.Fatalf("expected issue %s in report:\n%s", want, formatted)
		}
	}
}

func TestCheckOutcomeExhaustiveness(t *testing.T) {
	on := map[string]spec.FlowOutcome{
		"APPROVED":      {ToState: "APPROVED"},
		"MANUAL_REVIEW": {ToState: "UNDER_REVIEW"},
	}
	if err := CheckOutcomeExhaustiveness("order", "evaluate", []string{"APPROVED", "MANUAL_REVIEW"}, on); err != nil {
		t.Fatalf("expected exhaustive match, got: %v", err)
	}
	if err := CheckOutcomeExhaustiveness("order", "evaluate", []string{"APPROVED", "REJECTED"}, on); err == nil {
		t.Fatalf("expected mismatch error")
	}
}
