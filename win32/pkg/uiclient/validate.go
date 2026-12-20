package uiclient

import (
	"fmt"
	"net/mail"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// ProblemDetail implements RFC 9457 Problem Details with Portloom fieldErrors extension.
type ProblemDetail struct {
	Type        string              `json:"type,omitempty"`
	Title       string              `json:"title"`
	Status      int                 `json:"status"`
	Detail      string              `json:"detail,omitempty"`
	ErrorCode   string              `json:"errorCode,omitempty"`
	FieldErrors map[string][]string `json:"fieldErrors,omitempty"`
}

func (p *ProblemDetail) Error() string {
	if p == nil {
		return "unknown problem"
	}
	if p.Detail != "" {
		return fmt.Sprintf("HTTP %d %s: %s", p.Status, p.Title, p.Detail)
	}
	return fmt.Sprintf("HTTP %d %s", p.Status, p.Title)
}

// NewProblemDetail builds a ProblemDetail error payload.
func NewProblemDetail(status int, title, detail, errorCode string, fieldErrors map[string][]string) *ProblemDetail {
	return &ProblemDetail{
		Type:        fmt.Sprintf("https://portloom.dev/problems/%d", status),
		Title:       title,
		Status:      status,
		Detail:      detail,
		ErrorCode:   errorCode,
		FieldErrors: fieldErrors,
	}
}

// MapProblemFieldErrors extracts a normalized field -> messages map from an RFC 9457 ProblemDetail.
func MapProblemFieldErrors(problem *ProblemDetail) map[string][]string {
	out := map[string][]string{}
	if problem == nil {
		return out
	}
	for k, msgs := range problem.FieldErrors {
		if len(msgs) > 0 {
			out[k] = append([]string(nil), msgs...)
		}
	}
	return out
}

var (
	uuidPattern    = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	decimalPattern = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?$`)
)

// ValidateObject validates a form/request map against an OpenAPI 3.1 schema.
// Returns a fieldErrors map (empty when valid).
func ValidateObject(bundle *ContractBundle, schema *OpenAPISchema, data map[string]any) map[string][]string {
	errs := map[string][]string{}
	if schema == nil {
		return errs
	}
	resolved := bundle.ResolveSchema(schema)
	if resolved == nil {
		return errs
	}
	add := func(field, msg string) {
		errs[field] = append(errs[field], msg)
	}

	for _, reqField := range resolved.Required {
		v, ok := data[reqField]
		if !ok || v == nil {
			add(reqField, "This field is required.")
			continue
		}
		if s, isStr := v.(string); isStr && strings.TrimSpace(s) == "" {
			add(reqField, "This field is required.")
		}
	}

	for field, propRaw := range resolved.Properties {
		val, ok := data[field]
		if !ok || val == nil {
			continue
		}
		if s, isStr := val.(string); isStr && s == "" {
			continue
		}
		prop := bundle.ResolveSchema(propRaw)
		validateValue(bundle, field, prop, val, add)
	}
	return errs
}

func validateValue(bundle *ContractBundle, field string, prop *OpenAPISchema, val any, add func(string, string)) {
	if prop == nil {
		return
	}
	switch prop.Type {
	case "string":
		str, ok := val.(string)
		if !ok {
			add(field, "Must be a string.")
			return
		}
		if prop.MinLength != nil && len([]rune(str)) < *prop.MinLength {
			add(field, fmt.Sprintf("Must be at least %d characters.", *prop.MinLength))
		}
		if prop.MaxLength != nil && len([]rune(str)) > *prop.MaxLength {
			add(field, fmt.Sprintf("Must be at most %d characters.", *prop.MaxLength))
		}
		if prop.Pattern != "" {
			if re, err := regexp.Compile(prop.Pattern); err == nil && !re.MatchString(str) {
				add(field, fmt.Sprintf("Must match pattern %s.", prop.Pattern))
			}
		}
		switch prop.Format {
		case "email":
			if _, err := mail.ParseAddress(str); err != nil {
				add(field, "Must be a valid email address.")
			}
		case "uuid":
			if !uuidPattern.MatchString(str) {
				add(field, "Must be a valid UUID.")
			}
		case "decimal":
			if !decimalPattern.MatchString(str) {
				add(field, "Must be a valid decimal number.")
			}
		case "date-time":
			if _, err := time.Parse(time.RFC3339, str); err != nil {
				add(field, "Must be a valid RFC3339 date-time.")
			}
		}
	case "integer":
		f, ok := parseNumber(val)
		if !ok || f != float64(int64(f)) {
			add(field, "Must be an integer.")
			return
		}
		if prop.Minimum != nil && f < *prop.Minimum {
			add(field, fmt.Sprintf("Must be >= %v.", *prop.Minimum))
		}
	case "number":
		f, ok := parseNumber(val)
		if !ok {
			add(field, "Must be a number.")
			return
		}
		if prop.Minimum != nil && f < *prop.Minimum {
			add(field, fmt.Sprintf("Must be >= %v.", *prop.Minimum))
		}
	case "boolean":
		if _, ok := val.(bool); !ok {
			add(field, "Must be a boolean.")
		}
	case "array":
		items, ok := val.([]any)
		if !ok {
			add(field, "Must be a list.")
			return
		}
		if prop.MinItems != nil && len(items) < *prop.MinItems {
			add(field, fmt.Sprintf("Must contain at least %d item(s).", *prop.MinItems))
		}
		if prop.Items != nil {
			itemSchema := bundle.ResolveSchema(prop.Items)
			for idx, item := range items {
				if m, isMap := item.(map[string]any); isMap && itemSchema.Type == "object" {
					subErrs := ValidateObject(bundle, itemSchema, m)
					for sf, msgs := range subErrs {
						for _, msg := range msgs {
							add(fmt.Sprintf("%s[%d].%s", field, idx, sf), msg)
						}
					}
				}
			}
		}
	}
	if len(prop.Enum) > 0 {
		matched := false
		for _, candidate := range prop.Enum {
			if valuesEqual(val, candidate) {
				matched = true
				break
			}
		}
		if !matched {
			add(field, "Value is not an allowed option.")
		}
	}
}

func parseNumber(val any) (float64, bool) {
	if f, ok := toFloat(val); ok {
		return f, true
	}
	if s, ok := val.(string); ok {
		f, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
		return f, err == nil
	}
	return 0, false
}
