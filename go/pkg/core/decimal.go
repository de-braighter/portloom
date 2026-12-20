package core

import (
	"fmt"
	"math/big"
	"strings"
)

// ParseDecimal parses a decimal string (e.g. "1490.00") into an exact *big.Rat.
func ParseDecimal(raw string) (*big.Rat, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("empty decimal string")
	}
	r, ok := new(big.Rat).SetString(trimmed)
	if !ok {
		return nil, fmt.Errorf("invalid decimal %q", raw)
	}
	return r, nil
}

// CompareDecimals returns -1 if a < b, 0 if a == b, +1 if a > b.
func CompareDecimals(a, b string) (int, error) {
	ra, err := ParseDecimal(a)
	if err != nil {
		return 0, err
	}
	rb, err := ParseDecimal(b)
	if err != nil {
		return 0, err
	}
	return ra.Cmp(rb), nil
}

// FormatDecimal formats a decimal string or number with the given fractional scale.
func FormatDecimal(value any, scale int) (string, error) {
	switch v := value.(type) {
	case string:
		r, err := ParseDecimal(v)
		if err != nil {
			return "", err
		}
		return r.FloatString(scale), nil
	case *big.Rat:
		if v == nil {
			return "", nil
		}
		return v.FloatString(scale), nil
	case float64:
		r := new(big.Rat).SetFloat64(v)
		if r == nil {
			return "", fmt.Errorf("invalid float %v", v)
		}
		return r.FloatString(scale), nil
	case int:
		return big.NewRat(int64(v), 1).FloatString(scale), nil
	case int64:
		return big.NewRat(v, 1).FloatString(scale), nil
	case []byte:
		return FormatDecimal(string(v), scale)
	default:
		return FormatDecimal(fmt.Sprint(v), scale)
	}
}
