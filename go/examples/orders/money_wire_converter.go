package orders

import "portloom.dev/portloom-go/examples/orders/generated"

// MoneyWireConverter is a pure, framework-free bidirectional converter between
// wire (amount, currency) fields and the domain Money value object.
type MoneyWireConverter struct{}

func (MoneyWireConverter) ToRight(fields generated.MoneyWireConverterFields) (generated.Money, error) {
	return generated.Money{
		Amount:   fields.Amount,
		Currency: fields.Currency,
	}, nil
}

func (MoneyWireConverter) ToLeft(value generated.Money) (generated.MoneyWireConverterFields, error) {
	return generated.MoneyWireConverterFields{
		Amount:   value.Amount,
		Currency: value.Currency,
	}, nil
}
