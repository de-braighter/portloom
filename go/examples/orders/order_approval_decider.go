package orders

import (
	"fmt"

	"portloom.dev/portloom-go/examples/orders/generated"
	"portloom.dev/portloom-go/pkg/core"
)

// OrderApprovalDecider is a pure, framework-free stateless decision hook evaluating
// automatic approval, manual review, or rejection using exact decimal comparison.
type OrderApprovalDecider struct{}

func (OrderApprovalDecider) Decide(
	order generated.Order,
	customer generated.Customer,
	credit generated.CreditDecision,
) (generated.OrderApprovalOutcome, error) {
	if customer.Blocked || !credit.Solvent {
		return generated.OrderApprovalOutcomeRejected, nil
	}
	cmp, err := core.CompareDecimals(order.Total.Amount, customer.AutoApproveLimit)
	if err != nil {
		return "", fmt.Errorf("compare decimals %q vs %q: %w", order.Total.Amount, customer.AutoApproveLimit, err)
	}
	if cmp > 0 {
		return generated.OrderApprovalOutcomeManualReview, nil
	}
	return generated.OrderApprovalOutcomeApproved, nil
}
