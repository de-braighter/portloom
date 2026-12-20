package uiclient

import (
	"fmt"
	"reflect"
	"regexp"
	"strconv"
	"strings"
)

// DataScope holds the evaluation roots for DataPath expressions ($self, $params, $context, and page load keys).
type DataScope struct {
	Self    any
	Params  map[string]string
	Context map[string]any
	Data    map[string]any
}

// ResolveDataPath walks a Portloom DataPath against the provided DataScope.
func ResolveDataPath(path string, scope DataScope) (any, bool) {
	if path == "" {
		return nil, false
	}
	parts := strings.Split(path, ".")
	var cur any
	var ok bool
	switch parts[0] {
	case "$self":
		cur, ok = scope.Self, scope.Self != nil
	case "$params":
		if len(parts) == 1 {
			return scope.Params, scope.Params != nil
		}
		if scope.Params == nil {
			return nil, false
		}
		v, exists := scope.Params[parts[1]]
		if !exists {
			return nil, false
		}
		if len(parts) == 2 {
			return v, true
		}
		return nil, false
	case "$context":
		cur, ok = scope.Context, scope.Context != nil
	default:
		if scope.Data != nil {
			cur, ok = scope.Data[parts[0]]
		}
		if !ok {
			if m, isMap := scope.Self.(map[string]any); isMap {
				cur, ok = m[parts[0]]
			}
		}
	}
	if !ok {
		return nil, false
	}
	for _, seg := range parts[1:] {
		m, isMap := cur.(map[string]any)
		if !isMap {
			return nil, false
		}
		cur, ok = m[seg]
		if !ok {
			return nil, false
		}
	}
	return cur, true
}

// EvalCondition evaluates a Portloom ConditionRule against DataScope.
// A nil rule always evaluates to true.
func EvalCondition(rule *ConditionRule, scope DataScope) bool {
	if rule == nil {
		return true
	}
	val, present := ResolveDataPath(rule.Field, scope)
	if rule.IsPresent != nil {
		isNonEmpty := present && val != nil && fmt.Sprint(val) != ""
		return isNonEmpty == *rule.IsPresent
	}
	if rule.HasEquals {
		return valuesEqual(val, rule.Equals) && (present || rule.Equals == nil)
	}
	if rule.HasNotEq {
		return !valuesEqual(val, rule.NotEquals)
	}
	if len(rule.In) > 0 {
		for _, candidate := range rule.In {
			if present && valuesEqual(val, candidate) {
				return true
			}
		}
		return false
	}
	return true
}

func valuesEqual(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	if reflect.DeepEqual(a, b) {
		return true
	}
	af, aNum := toFloat(a)
	bf, bNum := toFloat(b)
	if aNum && bNum {
		return af == bf
	}
	return fmt.Sprint(a) == fmt.Sprint(b)
}

func toFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case int32:
		return float64(x), true
	case float64:
		return x, true
	case float32:
		return float64(x), true
	default:
		return 0, false
	}
}

var templateVarPattern = regexp.MustCompile(`\{\{\s*([^{}]+?)\s*\}\}`)

// InterpolateTemplate replaces {{DataPath}} placeholders with resolved values from scope.
func InterpolateTemplate(tmpl string, scope DataScope) string {
	if tmpl == "" {
		return ""
	}
	return templateVarPattern.ReplaceAllStringFunc(tmpl, func(match string) string {
		sub := templateVarPattern.FindStringSubmatch(match)
		if len(sub) < 2 {
			return ""
		}
		val, ok := ResolveDataPath(strings.TrimSpace(sub[1]), scope)
		if !ok || val == nil {
			return ""
		}
		return FormatScalar(val)
	})
}

// FormatScalar renders a JSON scalar cleanly without trailing .0 for whole numbers.
func FormatScalar(val any) string {
	if val == nil {
		return ""
	}
	switch v := val.(type) {
	case string:
		return v
	case bool:
		if v {
			return "true"
		}
		return "false"
	case float64:
		if v == float64(int64(v)) {
			return strconv.FormatInt(int64(v), 10)
		}
		return strconv.FormatFloat(v, 'f', -1, 64)
	case int:
		return strconv.Itoa(v)
	case int64:
		return strconv.FormatInt(v, 10)
	default:
		return fmt.Sprint(v)
	}
}

// FormatCurrency formats a decimal amount with its currency code.
func FormatCurrency(amount any, currency string) string {
	amt := strings.TrimSpace(FormatScalar(amount))
	if amt == "" {
		return ""
	}
	cur := strings.TrimSpace(currency)
	if cur == "" {
		return amt
	}
	return amt + " " + cur
}

// StringSlice extracts a []string from either []string or []any.
func StringSlice(v any) []string {
	switch arr := v.(type) {
	case []string:
		return append([]string(nil), arr...)
	case []any:
		out := make([]string, 0, len(arr))
		for _, item := range arr {
			out = append(out, fmt.Sprint(item))
		}
		return out
	default:
		return nil
	}
}

// StringMap extracts a map[string]string from either map[string]string or map[string]any.
func StringMap(v any) map[string]string {
	out := map[string]string{}
	switch m := v.(type) {
	case map[string]string:
		for k, val := range m {
			out[k] = val
		}
	case map[string]any:
		for k, val := range m {
			out[k] = fmt.Sprint(val)
		}
	}
	return out
}

// CloneMap performs a deep copy of a JSON-like map[string]any.
func CloneMap(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = cloneValue(v)
	}
	return dst
}

func cloneValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		return CloneMap(x)
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = cloneValue(item)
		}
		return out
	case []string:
		out := make([]string, len(x))
		copy(out, x)
		return out
	case map[string]string:
		out := make(map[string]string, len(x))
		for k, val := range x {
			out[k] = val
		}
		return out
	default:
		return v
	}
}
