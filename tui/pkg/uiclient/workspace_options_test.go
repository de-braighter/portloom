package uiclient

import (
	"testing"

	"gopkg.in/yaml.v3"
)

func TestWorkspaceOptionsDesugar(t *testing.T) {
	var ui UISpec
	err := yaml.Unmarshal([]byte(`workspaces:
  holds:
    basePath: /holds
    schema: Hold
    searchOperationId: searchHolds
    readOperationId: getHold
    createOperationId: createHold
    access: public
    createVariant: inline
    createLabelKey: hold.action.createHold
  orders:
    basePath: /orders
    schema: Order
    searchOperationId: searchOrders
    readOperationId: getOrder
    createOperationId: createOrder
    requiredScope: order:read
`), &ui)
	if err != nil {
		t.Fatal(err)
	}
	bundle := &ContractBundle{UI: ui, Pages: make(map[string]PageDefinition)}
	bundle.desugarPages()
	holds := bundle.Pages["holdsList"]
	if holds.Access != "public" || bundle.Pages["holdsDetail"].Access != "public" {
		t.Fatalf("expected public list and detail, got %q and %q", holds.Access, bundle.Pages["holdsDetail"].Access)
	}
	for _, block := range holds.Blocks {
		if block.OperationID != "createHold" {
			continue
		}
		if block.Variant != "inline" || block.Slot != "main" || block.TitleKey != "hold.action.createHold" || block.SubmitLabelKey != "hold.action.createHold" || block.OnSuccess.Effect == "close-dialog" {
			t.Fatalf("inline create block not faithfully desugared: %+v", block)
		}
		goto found
	}
	t.Fatal("missing inline create block")
found:
	if len(holds.Dialogs) != 0 {
		t.Fatal("inline create action must not synthesize a modal")
	}
	orders := bundle.Pages["ordersList"]
	if orders.Access != "authenticated" || orders.RequiredScopes[0] != "order:read" || orders.Blocks[len(orders.Blocks)-1].Variant != "modal" || orders.Dialogs["create"].TitleKey != "orders.create.title" {
		t.Fatalf("default workspace no longer preserves modal and authenticated defaults: %+v", orders)
	}
}
