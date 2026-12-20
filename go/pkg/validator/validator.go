package validator

import (
	"fmt"
	"sort"
	"strings"

	"portloom.dev/portloom-go/pkg/spec"
)

// Issue describes a single semantic validation finding.
type Issue struct {
	Code    string
	Pointer string
	Message string
}

// Report aggregates all validation findings.
type Report struct {
	Issues []Issue
}

// Valid returns true when zero issues were reported.
func (r Report) Valid() bool {
	return len(r.Issues) == 0
}

// Format returns a human-readable multiline report.
func (r Report) Format() string {
	var b strings.Builder
	for _, iss := range r.Issues {
		fmt.Fprintf(&b, "[%s] %s: %s\n", iss.Code, iss.Pointer, iss.Message)
	}
	return b.String()
}

// Validate checks the 7 semantic invariants of x-portloom v1.0 beyond YAML syntax.
func Validate(doc *spec.Document) Report {
	var r Report
	if doc == nil {
		r.add("DOC_NIL", "#", "document is nil")
		return r
	}
	if doc.Extension.Version != "1.0" {
		r.add("UNSUPPORTED_VERSION", "#/x-portloom/version", fmt.Sprintf("expected version '1.0', got %q", doc.Extension.Version))
	}
	if len(doc.Extension.Slices) == 0 {
		r.add("EMPTY_SLICES", "#/x-portloom/slices", "at least one slice must be declared")
	}

	checkReferentialIntegrity(doc, &r)
	checkFSMReachabilityAndDeadEnds(doc, &r)
	checkTimerConsistency(doc, &r)
	checkOutcomeBranchPresence(doc, &r)
	checkHTTPRetryIdempotency(doc, &r)
	checkPublicContractLeakGuard(doc, &r)
	checkHookSignatureCoherence(doc, &r)
	return r
}

func (r *Report) add(code, pointer, message string) {
	r.Issues = append(r.Issues, Issue{Code: code, Pointer: pointer, Message: message})
}

// CheckOutcomeExhaustiveness verifies that a Go Outcome string enum matches the YAML on: branches.
func CheckOutcomeExhaustiveness(sliceName, flowName string, goOutcomes []string, yamlOn map[string]spec.FlowOutcome) error {
	goSet := make(map[string]bool, len(goOutcomes))
	for _, o := range goOutcomes {
		goSet[o] = true
	}
	var missingInYAML, extraInYAML []string
	for _, o := range goOutcomes {
		if _, ok := yamlOn[o]; !ok {
			missingInYAML = append(missingInYAML, o)
		}
	}
	for k := range yamlOn {
		if !goSet[k] {
			extraInYAML = append(extraInYAML, k)
		}
	}
	sort.Strings(missingInYAML)
	sort.Strings(extraInYAML)
	if len(missingInYAML) > 0 || len(extraInYAML) > 0 {
		return fmt.Errorf("outcome exhaustiveness violation for %s.%s: missingInYaml=%v, extraInYaml=%v",
			sliceName, flowName, missingInYAML, extraInYAML)
	}
	return nil
}

// ResolveProjectionFields returns the effective domain fields after include/exclude/addFields.
func ResolveProjectionFields(doc *spec.Document, proj spec.Projection) (map[string]*spec.PortableSchema, []string) {
	fields := make(map[string]*spec.PortableSchema)
	var order []string
	if proj.FromSchema != "" {
		if base := doc.ResolveSchemaRef(proj.FromSchema); base != nil {
			include := toSet(proj.Include)
			exclude := toSet(proj.Exclude)
			keys := base.PropertyOrder
			if len(keys) == 0 {
				for k := range base.Properties {
					keys = append(keys, k)
				}
				sort.Strings(keys)
			}
			for _, name := range keys {
				if len(include) > 0 && !include[name] {
					continue
				}
				if exclude[name] {
					continue
				}
				fields[name] = base.Properties[name]
				order = append(order, name)
			}
		}
	}
	addKeys := proj.AddOrder
	if len(addKeys) == 0 {
		for k := range proj.AddFields {
			addKeys = append(addKeys, k)
		}
		sort.Strings(addKeys)
	}
	for _, name := range addKeys {
		if _, exists := fields[name]; !exists {
			order = append(order, name)
		}
		fields[name] = proj.AddFields[name]
	}
	return fields, order
}

// AvailableFlows returns all canonical flow names exposed by a slice (templates, http ops, explicit flows).
func AvailableFlows(sl *spec.Slice) map[string]bool {
	flows := make(map[string]bool)
	for name := range sl.Flows {
		flows[name] = true
	}
	for _, tpl := range sl.Templates {
		if tpl == "crud.all" {
			for _, verb := range []string{"create", "read", "update", "delete", "search", "upsert"} {
				flows[verb] = true
			}
		} else if strings.HasPrefix(tpl, "crud.") {
			flows[strings.TrimPrefix(tpl, "crud.")] = true
		} else if strings.HasPrefix(tpl, "custom.") {
			flows[tpl] = true
		}
	}
	if sl.HTTP != nil {
		for name := range sl.HTTP.Ops {
			flows[name] = true
		}
	}
	return flows
}

func checkReferentialIntegrity(doc *spec.Document, r *Report) {
	ext := doc.Extension
	for _, sliceName := range ext.SliceOrder {
		sl := ext.Slices[sliceName]
		base := "#/x-portloom/slices/" + sl.Name
		checkProjection(doc, sl.Model, base+"/model", r)

		if sl.HTTP != nil {
			if _, ok := ext.Upstreams[sl.HTTP.Upstream]; !ok {
				r.add("INV1_UNKNOWN_UPSTREAM", base+"/binding/http/upstream",
					fmt.Sprintf("HTTP binding references unknown upstream '%s'", sl.HTTP.Upstream))
			} else {
				upDoc := doc.UpstreamDocuments[sl.HTTP.Upstream]
				for _, opName := range sl.HTTP.OpOrder {
					op := sl.HTTP.Ops[opName]
					opPtr := base + "/binding/http/ops/" + opName
					if upDoc != nil && op.OperationID != "" {
						if _, ok := upDoc.OperationsByID[op.OperationID]; !ok {
							r.add("INV1_UNKNOWN_UPSTREAM_OPERATION", opPtr+"/operationId",
								fmt.Sprintf("Upstream '%s' does not define operationId '%s'", sl.HTTP.Upstream, op.OperationID))
						}
					}
					checkProjection(doc, op.Request, opPtr+"/request", r)
					checkProjection(doc, op.Response, opPtr+"/response", r)
				}
			}
		}
		if sl.Document != nil {
			checkProjection(doc, sl.Document.Projection, base+"/binding/document/projection", r)
		}
		for _, fname := range sl.FlowOrder {
			flow := sl.Flows[fname]
			fBase := base + "/flows/" + fname
			checkProjection(doc, flow.Input, fBase+"/input", r)
			for _, slot := range flow.LoadOrder {
				step := flow.Load[slot]
				checkFlowRefExists(ext, step.Call, fBase+"/load/"+slot+"/call", r)
			}
			if flow.Outcome != nil {
				checkEmits(doc, flow.Outcome.Emit, fBase+"/outcome/emit", r)
			}
			for _, branchKey := range flow.OnOrder {
				branch := flow.On[branchKey]
				checkEmits(doc, branch.Emit, fBase+"/on/"+branchKey+"/emit", r)
			}
		}
	}

	for _, msg := range ext.Triggers.Messages {
		base := "#/x-portloom/triggers/messages/" + msg.ID
		if _, ok := ext.Channels[msg.Channel]; !ok {
			r.add("INV1_UNKNOWN_CHANNEL", base+"/channel", fmt.Sprintf("unknown channel '%s'", msg.Channel))
		}
		if msg.DeadLetterChannel != "" {
			if _, ok := ext.Channels[msg.DeadLetterChannel]; !ok {
				r.add("INV1_UNKNOWN_CHANNEL", base+"/deadLetterChannel", fmt.Sprintf("unknown deadLetterChannel '%s'", msg.DeadLetterChannel))
			}
		}
		checkFlowRefExists(ext, msg.Target.Flow, base+"/target/flow", r)
		checkProjection(doc, msg.Target.Projection, base+"/target/projection", r)
	}

	for _, tim := range ext.Triggers.Timers {
		base := "#/x-portloom/triggers/timers/" + tim.ID
		checkFlowRefExists(ext, tim.Target.Flow, base+"/target/flow", r)
		checkProjection(doc, tim.Target.Projection, base+"/target/projection", r)
	}

	for _, pathOp := range doc.PathOperations {
		base := fmt.Sprintf("#/paths/%s/%s/x-portloom", pathOp.Path, strings.ToLower(pathOp.Method))
		checkFlowRefExists(ext, pathOp.Binding.Flow, base+"/flow", r)
	}
}

func checkProjection(doc *spec.Document, proj spec.Projection, pointer string, r *Report) {
	if proj.FromSchema != "" {
		if proj.IsUpstreamSchemaRef() {
			upName := proj.UpstreamName()
			if _, ok := doc.Extension.Upstreams[upName]; !ok {
				r.add("INV1_UNKNOWN_UPSTREAM", pointer+"/fromSchema", fmt.Sprintf("unknown upstream '%s'", upName))
			} else if upDoc := doc.UpstreamDocuments[upName]; upDoc != nil {
				if _, ok := upDoc.ComponentSchemas[proj.UpstreamSchemaName()]; !ok {
					r.add("INV1_UNKNOWN_SCHEMA", pointer+"/fromSchema",
						fmt.Sprintf("upstream '%s' does not define schema '%s'", upName, proj.UpstreamSchemaName()))
				}
			}
		} else if doc.ResolveSchemaRef(proj.FromSchema) == nil {
			r.add("INV1_UNKNOWN_SCHEMA", pointer+"/fromSchema", fmt.Sprintf("unknown schema '%s'", proj.FromSchema))
		}
	}
	for name, s := range proj.AddFields {
		checkSchemaRefs(doc, s, pointer+"/addFields/"+name, r)
	}
}

func checkSchemaRefs(doc *spec.Document, s *spec.PortableSchema, pointer string, r *Report) {
	if s == nil {
		return
	}
	if s.Ref != "" && doc.ResolveSchemaRef(s.Ref) == nil {
		r.add("INV1_UNKNOWN_SCHEMA", pointer+"/$ref", fmt.Sprintf("unknown schema reference '%s'", s.Ref))
	}
	if s.Items != nil {
		checkSchemaRefs(doc, s.Items, pointer+"/items", r)
	}
	for name, prop := range s.Properties {
		checkSchemaRefs(doc, prop, pointer+"/properties/"+name, r)
	}
}

func checkFlowRefExists(ext spec.Extension, ref spec.FlowRef, pointer string, r *Report) {
	if ref.Slice == "" {
		return
	}
	sl, ok := ext.Slices[ref.Slice]
	if !ok {
		r.add("INV1_UNKNOWN_SLICE", pointer, fmt.Sprintf("FlowRef '%s' references unknown slice '%s'", ref, ref.Slice))
		return
	}
	if !AvailableFlows(sl)[ref.Flow] {
		r.add("INV1_UNKNOWN_FLOW", pointer, fmt.Sprintf("slice '%s' does not define flow '%s'", sl.Name, ref.Flow))
	}
}

func checkEmits(doc *spec.Document, emits []spec.EmitStep, pointer string, r *Report) {
	for i, emit := range emits {
		ptr := fmt.Sprintf("%s[%d]", pointer, i)
		if _, ok := doc.Extension.Channels[emit.Channel]; !ok {
			r.add("INV1_UNKNOWN_CHANNEL", ptr+"/channel", fmt.Sprintf("unknown channel '%s'", emit.Channel))
		}
		checkProjection(doc, emit.Projection, ptr+"/projection", r)
	}
}

func checkFSMReachabilityAndDeadEnds(doc *spec.Document, r *Report) {
	for _, sliceName := range doc.Extension.SliceOrder {
		sl := doc.Extension.Slices[sliceName]
		if sl.State == nil {
			continue
		}
		base := "#/x-portloom/slices/" + sl.Name + "/state"
		allStates := make(map[string]bool)
		allStates[sl.State.Initial] = true
		for _, t := range sl.State.Terminal {
			allStates[t] = true
		}

		adjacency := make(map[string][]string)
		hasOutgoing := make(map[string]bool)

		for _, flow := range sl.Flows {
			targets := collectTargets(flow)
			for _, st := range flow.When.StateIn {
				allStates[st] = true
				hasOutgoing[st] = true
				adjacency[st] = append(adjacency[st], targets...)
			}
			for _, tg := range targets {
				allStates[tg] = true
			}
		}
		for _, tim := range doc.Extension.Triggers.Timers {
			if tim.Target.Flow.Slice != sl.Name {
				continue
			}
			for _, st := range tim.InStates {
				allStates[st] = true
				if _, ok := sl.Flows[tim.Target.Flow.Flow]; ok {
					hasOutgoing[st] = true
				}
			}
		}

		reachable := map[string]bool{sl.State.Initial: true}
		queue := []string{sl.State.Initial}
		for _, flow := range sl.Flows {
			if flow.IsCreationFlow(sl.State) {
				for _, target := range collectTargets(flow) {
					if !reachable[target] {
						reachable[target] = true
						queue = append(queue, target)
					}
				}
			}
		}
		for len(queue) > 0 {
			curr := queue[0]
			queue = queue[1:]
			for _, next := range adjacency[curr] {
				if !reachable[next] {
					reachable[next] = true
					queue = append(queue, next)
				}
			}
		}

		stateList := make([]string, 0, len(allStates))
		for s := range allStates {
			stateList = append(stateList, s)
		}
		sort.Strings(stateList)
		for _, st := range stateList {
			if !reachable[st] {
				r.add("INV2_FSM_UNREACHABLE_STATE", base,
					fmt.Sprintf("state '%s' in slice '%s' is unreachable from initial state '%s'", st, sl.Name, sl.State.Initial))
			}
			if !sl.State.IsTerminal(st) && !hasOutgoing[st] {
				r.add("INV2_FSM_DEAD_END_STATE", base,
					fmt.Sprintf("non-terminal state '%s' in slice '%s' has no outgoing flow or timer", st, sl.Name))
			}
		}
	}
}

func collectTargets(flow *spec.FlowDefinition) []string {
	var out []string
	if flow.Outcome != nil && flow.Outcome.ToState != "" {
		out = append(out, flow.Outcome.ToState)
	}
	for _, b := range flow.On {
		if b.ToState != "" {
			out = append(out, b.ToState)
		}
	}
	return out
}

func checkTimerConsistency(doc *spec.Document, r *Report) {
	for _, tim := range doc.Extension.Triggers.Timers {
		sl := doc.Extension.Slices[tim.Target.Flow.Slice]
		if sl == nil {
			continue
		}
		base := "#/x-portloom/triggers/timers/" + tim.ID
		flow := sl.Flows[tim.Target.Flow.Flow]
		if flow != nil && sl.State != nil {
			for _, st := range tim.InStates {
				if !flow.ContainsState(st) {
					r.add("INV3_TIMER_INVALID_STATE", base+"/inStates",
						fmt.Sprintf("timer state '%s' is not in flow '%s' allowed when.stateIn %v", st, tim.Target.Flow, flow.When.StateIn))
				}
			}
		}
		if tim.AtField != "" {
			fields, _ := ResolveProjectionFields(doc, sl.Model)
			fs := resolveFieldPathSchema(doc, fields, tim.AtField)
			if fs == nil {
				r.add("INV3_TIMER_UNKNOWN_AT_FIELD", base+"/atField",
					fmt.Sprintf("timer atField '%s' does not exist on slice '%s'", tim.AtField, sl.Name))
			} else if fs.Format != "date-time" {
				r.add("INV3_TIMER_INVALID_AT_FIELD_FORMAT", base+"/atField",
					fmt.Sprintf("timer atField '%s' must have format 'date-time' (found %q)", tim.AtField, fs.Format))
			}
		}
	}
}

func checkOutcomeBranchPresence(doc *spec.Document, r *Report) {
	for _, sl := range doc.Extension.Slices {
		for _, flow := range sl.Flows {
			if flow.IsDecisionFlow() && len(flow.On) == 0 {
				r.add("INV4_EMPTY_DECIDE_OUTCOMES",
					"#/x-portloom/slices/"+sl.Name+"/flows/"+flow.Name+"/on",
					fmt.Sprintf("decision flow '%s.%s' must declare at least one outcome branch under 'on'", sl.Name, flow.Name))
			}
		}
	}
}

func checkHTTPRetryIdempotency(doc *spec.Document, r *Report) {
	for _, sl := range doc.Extension.Slices {
		if sl.HTTP == nil {
			continue
		}
		up, ok := doc.Extension.Upstreams[sl.HTTP.Upstream]
		if !ok || up.Resilience == nil || up.Resilience.Retry == nil || up.Resilience.Retry.MaxAttempts <= 1 {
			continue
		}
		for _, op := range sl.HTTP.Ops {
			method := resolveUpstreamMethod(doc, sl.HTTP.Upstream, op)
			if (method == "POST" || method == "PATCH") && strings.TrimSpace(op.IdempotencyKeyFrom) == "" {
				r.add("INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY",
					"#/x-portloom/slices/"+sl.Name+"/binding/http/ops/"+op.Name,
					fmt.Sprintf("HTTP operation uses %s against retrying upstream '%s' without 'idempotencyKeyFrom'", method, sl.HTTP.Upstream))
			}
		}
	}
}

func checkPublicContractLeakGuard(doc *spec.Document, r *Report) {
	if comp, ok := doc.Raw["components"].(map[string]any); ok {
		if schemas, ok := comp["schemas"].(map[string]any); ok {
			scanForPortloomRef(schemas, "#/components/schemas", r)
		}
	}
	if paths, ok := doc.Raw["paths"].(map[string]any); ok {
		scanForPortloomRef(paths, "#/paths", r)
	}
}

func scanForPortloomRef(v any, pointer string, r *Report) {
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			if k == "$ref" {
				if ref, ok := val.(string); ok && strings.HasPrefix(ref, "#/x-portloom/") {
					r.add("INV6_PUBLIC_SCHEMA_LEAK", pointer+"/$ref",
						fmt.Sprintf("public OpenAPI contract must not reference internal extension schema '%s'", ref))
				}
			} else {
				scanForPortloomRef(val, pointer+"/"+k, r)
			}
		}
	case []any:
		for i, item := range x {
			scanForPortloomRef(item, fmt.Sprintf("%s[%d]", pointer, i), r)
		}
	}
}

func checkHookSignatureCoherence(doc *spec.Document, r *Report) {
	for name, slot := range doc.Extension.Context {
		if slot.Schema == nil || (slot.Schema.Ref != "" && doc.ResolveSchemaRef(slot.Schema.Ref) == nil) {
			r.add("INV7_UNRESOLVED_CONTEXT_SCHEMA", "#/x-portloom/context/"+name+"/schema",
				fmt.Sprintf("context slot '%s' schema cannot be resolved", name))
		}
	}
	for _, sl := range doc.Extension.Slices {
		fields, _ := ResolveProjectionFields(doc, sl.Model)
		for _, flow := range sl.Flows {
			basePtr := "#/x-portloom/slices/" + sl.Name + "/flows/" + flow.Name + "/load"
			for _, step := range flow.Load {
				ptr := basePtr + "/" + step.Slot
				if step.InputFrom != "" && step.InputFrom != sl.Name {
					relPath := strings.TrimPrefix(step.InputFrom, sl.Name+".")
					if resolveFieldPathSchema(doc, fields, relPath) == nil {
						r.add("INV7_UNRESOLVED_LOAD_INPUT_PATH", ptr+"/inputFrom",
							fmt.Sprintf("load step inputFrom '%s' cannot be resolved on slice '%s'", step.InputFrom, sl.Name))
					}
				}
				if target := doc.Extension.Slices[step.Call.Slice]; target != nil && target.Model.FromSchema != "" {
					if doc.ResolveSchemaRef(target.Model.FromSchema) == nil {
						r.add("INV7_UNRESOLVED_CALL_RESPONSE", ptr+"/call",
							fmt.Sprintf("target slice '%s' model schema cannot be resolved", target.Name))
					}
				}
			}
		}
	}
}

func resolveFieldPathSchema(doc *spec.Document, rootFields map[string]*spec.PortableSchema, path string) *spec.PortableSchema {
	parts := strings.Split(path, ".")
	curr := rootFields[parts[0]]
	for i := 1; i < len(parts) && curr != nil; i++ {
		if curr.Ref != "" {
			curr = doc.ResolveSchemaRef(curr.Ref)
		}
		if curr == nil {
			return nil
		}
		if curr.EffectiveType() == "array" && curr.Items != nil {
			curr = curr.Items
			if curr.Ref != "" {
				curr = doc.ResolveSchemaRef(curr.Ref)
			}
		}
		if curr == nil {
			return nil
		}
		curr = curr.Properties[parts[i]]
	}
	if curr != nil && curr.Ref != "" {
		return doc.ResolveSchemaRef(curr.Ref)
	}
	return curr
}

func resolveUpstreamMethod(doc *spec.Document, upstreamName string, op *spec.HTTPOp) string {
	if op.Method != "" {
		return strings.ToUpper(op.Method)
	}
	if upDoc := doc.UpstreamDocuments[upstreamName]; upDoc != nil && op.OperationID != "" {
		if upOp, ok := upDoc.OperationsByID[op.OperationID]; ok {
			return strings.ToUpper(upOp.Method)
		}
	}
	return ""
}

func toSet(items []string) map[string]bool {
	s := make(map[string]bool, len(items))
	for _, it := range items {
		s[it] = true
	}
	return s
}
