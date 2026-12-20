package sqlstore

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/spec"
)

func TestSQLiteRelationalStoreFiltersCASAndInfra(t *testing.T) {
	specPath := filepath.Join("..", "..", "..", "portloom-example-orders", "src", "main", "resources", "orders.openapi.yaml")
	doc, err := spec.ParseFile(specPath)
	if err != nil {
		t.Fatalf("ParseFile: %v", err)
	}

	db, dialect, err := OpenDB("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("OpenDB: %v", err)
	}
	defer db.Close()

	ctx := context.Background()
	if err := EnsureSchema(ctx, db, doc, dialect); err != nil {
		t.Fatalf("EnsureSchema: %v", err)
	}

	adapter, err := NewPersistenceAdapter(db, dialect, doc, doc.Extension.Slices["order"])
	if err != nil {
		t.Fatalf("NewPersistenceAdapter: %v", err)
	}

	order := map[string]any{
		"id":         "22222222-2222-4222-8222-222222222201",
		"customerId": "11111111-1111-4111-8111-111111111101",
		"status":     "DRAFT",
		"tenantId":   "11111111-1111-4111-8111-111111111111",
		"total":      map[string]any{"amount": "1490.00", "currency": "EUR"},
		"lines": []any{
			map[string]any{"position": int64(2), "productId": "33333333-3333-4333-8333-333333333302", "quantity": int64(1)},
			map[string]any{"position": int64(1), "productId": "33333333-3333-4333-8333-333333333301", "quantity": int64(2)},
		},
	}

	inserted, err := adapter.Insert(ctx, order)
	if err != nil {
		t.Fatalf("Insert: %v", err)
	}
	if inserted.Version != 0 {
		t.Fatalf("expected version 0, got %d", inserted.Version)
	}

	// Verify flattened SQL columns directly
	var totalAmt, totalCurr string
	if err := db.QueryRowContext(ctx, "SELECT total_amount, total_currency FROM orders WHERE id = ?", order["id"]).Scan(&totalAmt, &totalCurr); err != nil {
		t.Fatalf("query flattened cols: %v", err)
	}
	if totalAmt != "1490.00" || totalCurr != "EUR" {
		t.Fatalf("unexpected flattened money: %s %s", totalAmt, totalCurr)
	}

	// Read back checks 1:N orderBy position ASC
	got, found, err := adapter.ReadVersioned(ctx, "22222222-2222-4222-8222-222222222201")
	if err != nil || !found {
		t.Fatalf("ReadVersioned: found=%v err=%v", found, err)
	}
	lines := got.Value["lines"].([]any)
	if len(lines) != 2 || lines[0].(map[string]any)["position"].(int64) != 1 {
		t.Fatalf("expected lines ordered by position ASC, got %+v", lines)
	}

	// Stale CAS update -> OPTIMISTIC_LOCK_CONFLICT
	_, err = adapter.UpdateVersioned(ctx, order, 99)
	if !perrors.IsErrorCode(err, "OPTIMISTIC_LOCK_CONFLICT") {
		t.Fatalf("expected OPTIMISTIC_LOCK_CONFLICT, got %v", err)
	}

	// Search by 1:N EXISTS subquery lines.productId
	page, err := adapter.Search(ctx, core.SearchRequest{
		Filters: []core.FilterComparison{{Field: "lines.productId", Op: core.OpEq, Value: "33333333-3333-4333-8333-333333333301"}},
		Page:    0,
		Size:    10,
		Sort:    []core.SortCriteria{{Field: "id", Direction: "DESC"}},
	})
	if err != nil || page.TotalElements != 1 {
		t.Fatalf("expected 1 order matching lines.productId, got total=%d err=%v", page.TotalElements, err)
	}

	// Search with containsIgnoreCase on status
	page2, err := adapter.Search(ctx, core.SearchRequest{
		Filters: []core.FilterComparison{{Field: "status", Op: core.OpContainsIgnoreCase, Value: "raf"}},
		Page:    0,
		Size:    10,
	})
	if err != nil || page2.TotalElements != 1 {
		t.Fatalf("expected 1 order matching containsIgnoreCase, got total=%d err=%v", page2.TotalElements, err)
	}

	// Wildcard characters (%, _, \) in LIKE filters must be escaped, not treated as SQL wildcards
	for _, op := range []core.FilterOp{core.OpContains, core.OpContainsIgnoreCase, core.OpStartsWith} {
		for _, lit := range []string{"%", "D_A", `D\R`} {
			pWild, err := adapter.Search(ctx, core.SearchRequest{
				Filters: []core.FilterComparison{{Field: "status", Op: op, Value: lit}},
				Page:    0,
				Size:    10,
			})
			if err != nil || pWild.TotalElements != 0 {
				t.Fatalf("expected 0 matches for escaped literal %q with op %s, got total=%d err=%v",
					lit, op, pWild.TotalElements, err)
			}
		}
	}

	// SQL injection sortField rejected
	_, err = adapter.Search(ctx, core.SearchRequest{
		Page: 0,
		Size: 10,
		Sort: []core.SortCriteria{{Field: "id; DROP TABLE orders--", Direction: "ASC"}},
	})
	if !perrors.IsErrorCode(err, "DOMAIN_VALIDATION_FAILED") {
		t.Fatalf("expected DOMAIN_VALIDATION_FAILED on bad sortField, got %v", err)
	}

	// Transaction rollback rolls back aggregate + outbox atomically
	uow := NewSQLUnitOfWork(db)
	outbox := NewSQLOutboxStore(db, dialect)
	inbox := NewSQLInboxStore(db, dialect, time.Now)
	timers := NewSQLTimerStore(db, dialect)

	rbErr := uow.RunInTx(ctx, func(txCtx context.Context) error {
		bad := map[string]any{
			"id":         "22222222-2222-4222-8222-222222222299",
			"customerId": "11111111-1111-4111-8111-111111111101",
			"status":     "DRAFT",
			"tenantId":   "11111111-1111-4111-8111-111111111111",
			"total":      map[string]any{"amount": "10.00", "currency": "EUR"},
			"lines":      []any{},
		}
		if _, err := adapter.Insert(txCtx, bad); err != nil {
			return err
		}
		if err := outbox.Append(txCtx, core.EventEnvelope{
			EventID: "ev-rb", Channel: "orderEvents", EventType: "order.x", OccurredAt: time.Now().UTC(),
		}); err != nil {
			return err
		}
		return perrors.FieldValidationError("Order", "lines", "rollback")
	})
	if rbErr == nil {
		t.Fatalf("expected rollback error")
	}
	if _, found, _ := adapter.ReadVersioned(ctx, "22222222-2222-4222-8222-222222222299"); found {
		t.Fatalf("expected rolled-back order not to exist")
	}
	if events, _ := outbox.AllEvents(ctx); len(events) != 0 {
		t.Fatalf("expected 0 outbox events after rollback, got %d", len(events))
	}

	// Inbox deduplication
	first, err := inbox.MarkIfAbsent(ctx, "sub1", "k1")
	if err != nil || !first {
		t.Fatalf("expected first inbox mark true, got %v %v", first, err)
	}
	second, err := inbox.MarkIfAbsent(ctx, "sub1", "k1")
	if err != nil || second {
		t.Fatalf("expected duplicate inbox mark false, got %v %v", second, err)
	}

	// Timer arm/find/cancel
	now := time.Now().UTC().Truncate(time.Second)
	if err := timers.Arm(ctx, core.ScheduledTimer{
		TimerID: "t1", SliceName: "order", AggregateID: "o1", TimerName: "review-sla-deadline",
		FlowName: "expireReview", InStates: []string{"UNDER_REVIEW"}, DueAt: now.Add(time.Hour),
	}); err != nil {
		t.Fatalf("Arm: %v", err)
	}
	if due, _ := timers.FindDue(ctx, now.Add(2*time.Hour)); len(due) != 1 {
		t.Fatalf("expected 1 due timer, got %d", len(due))
	}
	if err := timers.CancelTimersLeavingState(ctx, "order", "o1", "CANCELLED"); err != nil {
		t.Fatalf("CancelTimersLeavingState: %v", err)
	}
	if due, _ := timers.FindDue(ctx, now.Add(2*time.Hour)); len(due) != 0 {
		t.Fatalf("expected 0 due timers after cancel, got %d", len(due))
	}
}
