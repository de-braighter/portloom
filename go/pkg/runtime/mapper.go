package runtime

import (
	"fmt"
	"strings"

	"portloom.dev/portloom-go/pkg/spec"
)

// ServerOwnedFields returns the set of aggregate field names that wire input must never set directly:
// the slice key, FSM state field, all model.addFields, and any relational/document optimistic-lock or ID fields.
func ServerOwnedFields(sl *spec.Slice) map[string]bool {
	owned := make(map[string]bool)
	if sl == nil {
		return owned
	}
	if sl.Key != "" {
		owned[sl.Key] = true
	}
	if sl.State != nil && sl.State.Field != "" {
		owned[sl.State.Field] = true
	}
	for name := range sl.Model.AddFields {
		owned[name] = true
	}
	if sl.Relational != nil {
		if sl.Relational.PrimaryKey != "" {
			owned[sl.Relational.PrimaryKey] = true
		}
		if sl.Relational.OptimisticLockColumn != "" {
			owned[sl.Relational.OptimisticLockColumn] = true
		}
		if sl.Relational.OptimisticLockEnabled {
			owned["version"] = true
		}
	}
	if sl.Document != nil {
		if sl.Document.DocumentID != "" {
			owned[sl.Document.DocumentID] = true
		}
		if sl.Document.OptimisticLock {
			owned["version"] = true
		}
	}
	return owned
}

// strictServerOwnedFields excludes model.addFields that are explicitly computed by a model.map projection rule
// (such as a Money value object computed via converterHook from wire fields).
func strictServerOwnedFields(sl *spec.Slice) map[string]bool {
	owned := ServerOwnedFields(sl)
	if sl == nil {
		return owned
	}
	for target, rule := range sl.Model.Map {
		if rule.Ignore {
			continue
		}
		if target == sl.Key {
			continue
		}
		if sl.State != nil && target == sl.State.Field {
			continue
		}
		if sl.Relational != nil && (target == sl.Relational.PrimaryKey || target == sl.Relational.OptimisticLockColumn || (sl.Relational.OptimisticLockEnabled && target == "version")) {
			continue
		}
		if sl.Document != nil && (target == sl.Document.DocumentID || (sl.Document.OptimisticLock && target == "version")) {
			continue
		}
		if _, isAdd := sl.Model.AddFields[target]; isAdd && (rule.ConverterHook != "" || rule.From != "" || len(rule.Fields) > 0) {
			delete(owned, target)
		}
	}
	return owned
}

// MapWireToDomain projects an incoming wire DTO map onto a slice's domain aggregate map,
// stripping server-owned fields from wire input, applying Projection.Map (including multi-field converterHook
// like money-wire-converter), excluding flattened wire source fields, and applying server defaults last.
func MapWireToDomain(
	doc *spec.Document,
	sl *spec.Slice,
	hooks *HookRegistry,
	input map[string]any,
	defaults map[string]any,
) (map[string]any, error) {
	out := make(map[string]any)
	ownedSet := ServerOwnedFields(sl)
	strictOwned := strictServerOwnedFields(sl)

	var excludeSet map[string]bool
	if sl != nil {
		excludeSet = make(map[string]bool, len(sl.Model.Exclude))
		for _, ex := range sl.Model.Exclude {
			excludeSet[ex] = true
		}
	}
	for k, v := range input {
		if excludeSet[k] || ownedSet[k] {
			continue
		}
		out[k] = deepCopyValue(v)
	}

	// Apply projection.map rules (e.g. total: { fields: [amount, currency], converterHook: money-wire-converter })
	if sl != nil {
		for target, rule := range sl.Model.Map {
			if rule.Ignore || strictOwned[target] {
				continue
			}
			if rule.ConverterHook != "" {
				conv, ok := hooks.Converter(rule.ConverterHook)
				if !ok || conv.ToRight == nil {
					return nil, fmt.Errorf("missing converter hook '%s' for target field '%s'", rule.ConverterHook, target)
				}
				fieldsMap := make(map[string]any)
				if len(rule.Fields) > 0 {
					for _, f := range rule.Fields {
						fieldsMap[f] = readPath(input, f)
					}
				} else if rule.From != "" {
					fieldsMap[rule.From] = readPath(input, rule.From)
				} else {
					fieldsMap[target] = readPath(input, target)
				}
				converted, err := conv.ToRight(fieldsMap)
				if err != nil {
					return nil, err
				}
				out[target] = converted
			} else if rule.From != "" {
				if val := readPath(input, rule.From); val != nil {
					out[target] = deepCopyValue(val)
				} else if rule.DefaultValue != nil {
					out[target] = deepCopyValue(rule.DefaultValue)
				}
			} else if rule.DefaultValue != nil {
				if _, exists := out[target]; !exists {
					out[target] = deepCopyValue(rule.DefaultValue)
				}
			}
		}
	}

	// Server defaults always win over any wire input.
	for k, v := range defaults {
		out[k] = deepCopyValue(v)
	}
	_ = doc
	return out, nil
}

// MergeWireIntoDomain merges non-owned wire input fields onto an existing loaded aggregate,
// ensuring server-owned fields (key, state, addFields like tenantId, version) cannot be mutated by wire input.
func MergeWireIntoDomain(
	doc *spec.Document,
	sl *spec.Slice,
	hooks *HookRegistry,
	existing map[string]any,
	input map[string]any,
) (map[string]any, error) {
	out := cloneMap(existing)
	if out == nil {
		out = make(map[string]any)
	}
	if len(input) == 0 {
		return out, nil
	}
	ownedSet := ServerOwnedFields(sl)
	strictOwned := strictServerOwnedFields(sl)

	var excludeSet map[string]bool
	if sl != nil {
		excludeSet = make(map[string]bool, len(sl.Model.Exclude))
		for _, ex := range sl.Model.Exclude {
			excludeSet[ex] = true
		}
	}
	for k, v := range input {
		if excludeSet[k] || ownedSet[k] {
			continue
		}
		out[k] = deepCopyValue(v)
	}

	if sl != nil {
		for target, rule := range sl.Model.Map {
			if rule.Ignore || strictOwned[target] {
				continue
			}
			if rule.ConverterHook != "" {
				hasSource := false
				fieldsMap := make(map[string]any)
				if len(rule.Fields) > 0 {
					for _, f := range rule.Fields {
						val := readPath(input, f)
						if val != nil {
							hasSource = true
						}
						fieldsMap[f] = val
					}
				} else if rule.From != "" {
					val := readPath(input, rule.From)
					if val != nil {
						hasSource = true
					}
					fieldsMap[rule.From] = val
				} else {
					val := readPath(input, target)
					if val != nil {
						hasSource = true
					}
					fieldsMap[target] = val
				}
				if !hasSource {
					continue
				}
				conv, ok := hooks.Converter(rule.ConverterHook)
				if !ok || conv.ToRight == nil {
					return nil, fmt.Errorf("missing converter hook '%s' for target field '%s'", rule.ConverterHook, target)
				}
				converted, err := conv.ToRight(fieldsMap)
				if err != nil {
					return nil, err
				}
				out[target] = converted
			} else if rule.From != "" {
				if val := readPath(input, rule.From); val != nil {
					out[target] = deepCopyValue(val)
				}
			}
		}
	}

	// Re-pin strictly server-owned fields from existing aggregate so they never drift.
	for k := range strictOwned {
		if existing != nil {
			if prev, exists := existing[k]; exists {
				out[k] = deepCopyValue(prev)
				continue
			}
		}
		delete(out, k)
	}
	_ = doc
	return out, nil
}

// MapDomainToWire projects a domain aggregate map back to its public wire DTO schema,
// flattening value objects via ToLeft converter hooks and omitting internal addFields (e.g. tenantId).
func MapDomainToWire(
	doc *spec.Document,
	sl *spec.Slice,
	hooks *HookRegistry,
	domain map[string]any,
	responseSchemaRef string,
) (map[string]any, error) {
	if domain == nil {
		return nil, nil
	}
	if responseSchemaRef == "" {
		responseSchemaRef = sl.Model.FromSchema
	}
	wireSchema := doc.ResolveSchemaRef(responseSchemaRef)
	out := make(map[string]any)

	// Run reverse converter mappings first so flattened wire fields become available.
	reverseValues := make(map[string]any)
	for target, rule := range sl.Model.Map {
		if rule.Ignore || rule.ConverterHook == "" {
			continue
		}
		conv, ok := hooks.Converter(rule.ConverterHook)
		if !ok || conv.ToLeft == nil {
			return nil, fmt.Errorf("missing reverse converter hook '%s' for field '%s'", rule.ConverterHook, target)
		}
		valMap, ok := domain[target].(map[string]any)
		if !ok {
			continue
		}
		left, err := conv.ToLeft(valMap)
		if err != nil {
			return nil, err
		}
		for lk, lv := range left {
			reverseValues[lk] = lv
		}
	}

	if wireSchema != nil && len(wireSchema.Properties) > 0 {
		for propName := range wireSchema.Properties {
			if lv, ok := reverseValues[propName]; ok {
				out[propName] = deepCopyValue(lv)
				continue
			}
			if dv, ok := domain[propName]; ok {
				out[propName] = deepCopyValue(dv)
			}
		}
		return out, nil
	}

	// Fallback: copy non-addFields from domain plus reverse values.
	internalFields := make(map[string]bool, len(sl.Model.AddFields))
	for name := range sl.Model.AddFields {
		internalFields[name] = true
	}
	for k, v := range domain {
		if internalFields[k] {
			continue
		}
		out[k] = deepCopyValue(v)
	}
	for k, v := range reverseValues {
		out[k] = deepCopyValue(v)
	}
	return out, nil
}

// MapProjectionBySchema projects a domain map into a target DTO schema using x-portloom.from annotations
// (used for event emission payloads like OrderEventDto and outbound RPC requests like CreditCheckReqDto).
func MapProjectionBySchema(
	doc *spec.Document,
	schemaRef string,
	source map[string]any,
) map[string]any {
	if source == nil {
		return nil
	}
	if schemaRef == "" {
		return cloneMap(source)
	}
	schema := doc.ResolveSchemaRef(schemaRef)
	if schema == nil || len(schema.Properties) == 0 {
		return cloneMap(source)
	}
	out := make(map[string]any, len(schema.Properties))
	for propName, propSchema := range schema.Properties {
		srcPath := propName
		if propSchema != nil && propSchema.FromPath != "" {
			srcPath = propSchema.FromPath
		}
		if val := readPath(source, srcPath); val != nil {
			out[propName] = deepCopyValue(val)
		}
	}
	return out
}

func readPath(root map[string]any, path string) any {
	if root == nil || path == "" {
		return nil
	}
	parts := strings.Split(path, ".")
	var curr any = root
	for _, seg := range parts {
		m, ok := curr.(map[string]any)
		if !ok {
			return nil
		}
		curr = m[seg]
	}
	return curr
}

func cloneMap(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = deepCopyValue(v)
	}
	return dst
}

func deepCopyValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		return cloneMap(x)
	case []any:
		arr := make([]any, len(x))
		for i, item := range x {
			arr[i] = deepCopyValue(item)
		}
		return arr
	default:
		return v
	}
}
