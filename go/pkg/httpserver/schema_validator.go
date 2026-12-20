package httpserver

import (
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"net/mail"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/spec"
)

var emailSimplePattern = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)

// ValidatePathParams validates OpenAPI path parameters (uuid, integer).
func ValidatePathParams(op spec.PathOperation, pathVal func(string) string) error {
	for name, rawSchema := range op.PathParamSchemas {
		val := pathVal(name)
		if val == "" {
			continue
		}
		if rawSchema.Format == "uuid" {
			if _, err := uuid.Parse(val); err != nil {
				return perrors.FieldValidationError(op.OperationID, name, "must be a valid UUID")
			}
		} else if rawSchema.EffectiveType() == "integer" {
			if _, err := strconv.ParseInt(val, 10, 64); err != nil {
				return perrors.FieldValidationError(op.OperationID, name, "must be an integer")
			}
		}
	}
	return nil
}

// ValidateRequestBody validates a decoded JSON value against the operation's OpenAPI 3.1 schema.
func ValidateRequestBody(doc *spec.Document, op spec.PathOperation, isSearch bool, body any) error {
	if op.RequestSchemaRef == "" {
		return nil
	}
	if body == nil {
		if op.RequestRequired {
			return perrors.FieldValidationError(op.OperationID, "body", "request body is required")
		}
		return nil
	}
	target := body
	if isSearch {
		if m, ok := body.(map[string]any); ok {
			if nested, hasFilters := m["filters"].(map[string]any); hasFilters {
				target = nested
			}
		}
	}
	schema := doc.ResolveSchemaRef(op.RequestSchemaRef)
	if schema == nil {
		return nil
	}
	return validateValue(doc, op.OperationID, "$", target, schema)
}

func validateValue(doc *spec.Document, scope, path string, value any, rawSchema *spec.PortableSchema) error {
	schema := rawSchema
	if schema != nil && schema.Ref != "" {
		schema = doc.ResolveSchemaRef(schema.Ref)
	}
	if schema == nil {
		return nil
	}
	if value == nil {
		if schema.Nullable {
			return nil
		}
		return perrors.FieldValidationError(scope, path, "must not be null")
	}

	switch schema.EffectiveType() {
	case "object":
		m, ok := value.(map[string]any)
		if !ok {
			return perrors.FieldValidationError(scope, path, "must be a JSON object")
		}
		return validateObject(doc, scope, path, m, schema)
	case "array":
		arr, ok := value.([]any)
		if !ok {
			return perrors.FieldValidationError(scope, path, "must be a JSON array")
		}
		return validateArray(doc, scope, path, arr, schema)
	case "string":
		s, ok := value.(string)
		if !ok {
			return perrors.FieldValidationError(scope, path, "must be a string")
		}
		return validateString(scope, path, s, schema)
	case "integer":
		num, ok := toBigRatExact(value, true)
		if !ok {
			return perrors.FieldValidationError(scope, path, "must be an integer")
		}
		return validateNumberBounds(scope, path, num, schema)
	case "number":
		num, ok := toBigRatExact(value, false)
		if !ok {
			return perrors.FieldValidationError(scope, path, "must be a number")
		}
		return validateNumberBounds(scope, path, num, schema)
	case "boolean":
		if _, ok := value.(bool); !ok {
			return perrors.FieldValidationError(scope, path, "must be a boolean")
		}
	}
	return nil
}

func validateObject(doc *spec.Document, scope, path string, obj map[string]any, schema *spec.PortableSchema) error {
	for _, req := range schema.Required {
		val, exists := obj[req]
		if !exists || val == nil {
			propSchema := schema.Properties[req]
			if propSchema != nil && propSchema.Ref != "" {
				propSchema = doc.ResolveSchemaRef(propSchema.Ref)
			}
			if !exists || propSchema == nil || !propSchema.Nullable {
				return perrors.FieldValidationError(scope, qualify(path, req), "is required")
			}
		}
	}

	disallowAdditional := false
	var additionalSchema *spec.PortableSchema
	switch ap := schema.AdditionalProperties.(type) {
	case bool:
		disallowAdditional = !ap
	case *spec.PortableSchema:
		additionalSchema = ap
	}

	for field, val := range obj {
		if propSchema, ok := schema.Properties[field]; ok {
			if err := validateValue(doc, scope, qualify(path, field), val, propSchema); err != nil {
				return err
			}
		} else if disallowAdditional {
			return perrors.FieldValidationError(scope, qualify(path, field), "unknown property is not allowed")
		} else if additionalSchema != nil {
			if err := validateValue(doc, scope, qualify(path, field), val, additionalSchema); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateArray(doc *spec.Document, scope, path string, arr []any, schema *spec.PortableSchema) error {
	if schema.MinItems != nil && len(arr) < *schema.MinItems {
		return perrors.FieldValidationError(scope, path, fmt.Sprintf("must contain at least %d item(s)", *schema.MinItems))
	}
	if schema.MaxItems != nil && len(arr) > *schema.MaxItems {
		return perrors.FieldValidationError(scope, path, fmt.Sprintf("must contain at most %d item(s)", *schema.MaxItems))
	}
	if schema.UniqueItems {
		seen := make(map[string]bool, len(arr))
		for _, item := range arr {
			b, _ := json.Marshal(item)
			key := string(b)
			if seen[key] {
				return perrors.FieldValidationError(scope, path, "must contain unique items")
			}
			seen[key] = true
		}
	}
	if schema.Items != nil {
		for i, item := range arr {
			if err := validateValue(doc, scope, fmt.Sprintf("%s[%d]", path, i), item, schema.Items); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateString(scope, path, text string, schema *spec.PortableSchema) error {
	if schema.MinLength != nil && len([]rune(text)) < *schema.MinLength {
		return perrors.FieldValidationError(scope, path, fmt.Sprintf("length must be >= %d", *schema.MinLength))
	}
	if schema.MaxLength != nil && len([]rune(text)) > *schema.MaxLength {
		return perrors.FieldValidationError(scope, path, fmt.Sprintf("length must be <= %d", *schema.MaxLength))
	}
	if schema.Pattern != "" {
		re, err := regexp.Compile(schema.Pattern)
		if err == nil && !re.MatchString(text) {
			return perrors.FieldValidationError(scope, path, "does not match pattern "+schema.Pattern)
		}
	}
	if len(schema.Enum) > 0 {
		matched := false
		for _, allowed := range schema.Enum {
			if text == allowed {
				matched = true
				break
			}
		}
		if !matched {
			return perrors.FieldValidationError(scope, path, "is not a valid enum value")
		}
	}
	switch schema.Format {
	case "uuid":
		if _, err := uuid.Parse(text); err != nil {
			return perrors.FieldValidationError(scope, path, "must be a valid UUID")
		}
	case "decimal":
		if _, ok := new(big.Rat).SetString(strings.TrimSpace(text)); !ok {
			return perrors.FieldValidationError(scope, path, "must be a valid decimal string")
		}
	case "date-time":
		if _, err := time.Parse(time.RFC3339Nano, text); err != nil {
			if _, err2 := time.Parse(time.RFC3339, text); err2 != nil {
				return perrors.FieldValidationError(scope, path, "must be an ISO-8601 date-time")
			}
		}
	case "duration":
		if _, err := spec.ParseISODuration(text); err != nil {
			return perrors.FieldValidationError(scope, path, "must be an ISO-8601 duration")
		}
	case "email":
		if !emailSimplePattern.MatchString(text) {
			return perrors.FieldValidationError(scope, path, "must be a valid email address")
		}
		if _, err := mail.ParseAddress(text); err != nil {
			return perrors.FieldValidationError(scope, path, "must be a valid email address")
		}
	}
	return nil
}

func validateNumberBounds(scope, path string, num *big.Rat, schema *spec.PortableSchema) error {
	if schema.Minimum != nil {
		minRat := new(big.Rat).SetFloat64(*schema.Minimum)
		if minRat != nil && num.Cmp(minRat) < 0 {
			return perrors.FieldValidationError(scope, path, fmt.Sprintf("must be >= %v", *schema.Minimum))
		}
	}
	if schema.Maximum != nil {
		maxRat := new(big.Rat).SetFloat64(*schema.Maximum)
		if maxRat != nil && num.Cmp(maxRat) > 0 {
			return perrors.FieldValidationError(scope, path, fmt.Sprintf("must be <= %v", *schema.Maximum))
		}
	}
	return nil
}

func toBigRatExact(val any, requireIntegral bool) (*big.Rat, bool) {
	switch v := val.(type) {
	case json.Number:
		s := v.String()
		r, ok := new(big.Rat).SetString(s)
		if !ok {
			return nil, false
		}
		if requireIntegral && !r.IsInt() {
			return nil, false
		}
		return r, true
	case int:
		return big.NewRat(int64(v), 1), true
	case int64:
		return big.NewRat(v, 1), true
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return nil, false
		}
		if requireIntegral && math.Trunc(v) != v {
			return nil, false
		}
		r := new(big.Rat).SetFloat64(v)
		return r, r != nil
	default:
		return nil, false
	}
}

func qualify(base, field string) string {
	if base == "$" {
		return field
	}
	return base + "." + field
}
