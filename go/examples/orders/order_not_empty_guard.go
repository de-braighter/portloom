package orders

import (
	"portloom.dev/portloom-go/examples/orders/generated"
	perrors "portloom.dev/portloom-go/pkg/errors"
)

// OrderNotEmptyGuard is a pure, framework-free domain guard rejecting order drafts without line items.
type OrderNotEmptyGuard struct{}

func (OrderNotEmptyGuard) Check(order generated.Order) error {
	if len(order.Lines) == 0 {
		return perrors.FieldValidationError("Order", "lines", "must contain at least one line")
	}
	return nil
}
