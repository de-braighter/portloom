package spec

import "encoding/json"

const ExtensionKey = "x-portloom"

// Sanitize strips all "x-portloom" keys recursively from the parsed OpenAPI document
// so internal persistence, package, upstream, and hook details never leak externally.
func Sanitize(doc *Document) map[string]any {
	if doc == nil || doc.Raw == nil {
		return map[string]any{}
	}
	stripped, _ := stripValue(doc.Raw).(map[string]any)
	if stripped == nil {
		return map[string]any{}
	}
	return stripped
}

// SanitizedJSON encodes the sanitized OpenAPI 3.1 contract as pretty-printed JSON.
func SanitizedJSON(doc *Document) ([]byte, error) {
	return json.MarshalIndent(Sanitize(doc), "", "  ")
}

func stripValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			if k == ExtensionKey {
				continue
			}
			out[k] = stripValue(val)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = stripValue(item)
		}
		return out
	default:
		return v
	}
}
