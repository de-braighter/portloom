package runtime

import (
	"strings"

	"portloom.dev/portloom-go/pkg/spec"
)

var allCrudVerbs = []string{"create", "read", "update", "delete", "search", "upsert"}

// ExpandSliceFlows desugars crud.* / custom.* presets and binding.http.ops into canonical FlowDefinitions.
func ExpandSliceFlows(sl *spec.Slice, customTemplates map[string]spec.FlowDefinition) map[string]*spec.FlowDefinition {
	out := make(map[string]*spec.FlowDefinition)

	for _, tpl := range sl.Templates {
		if tpl == "crud.all" {
			for _, verb := range allCrudVerbs {
				out[verb] = buildCrudFlow(sl, verb)
			}
		} else if strings.HasPrefix(tpl, "crud.") {
			verb := strings.TrimPrefix(tpl, "crud.")
			out[verb] = buildCrudFlow(sl, verb)
		} else if custom, ok := customTemplates[tpl]; ok {
			copyFlow := custom
			copyFlow.Name = tpl
			out[tpl] = &copyFlow
		}
	}

	if sl.HTTP != nil {
		for _, opName := range sl.HTTP.OpOrder {
			op := sl.HTTP.Ops[opName]
			if _, exists := out[op.Name]; !exists {
				none := spec.FlowOutcome{Commit: spec.CommitNone}
				out[op.Name] = &spec.FlowDefinition{
					Name:    op.Name,
					Input:   op.Request,
					Load:    map[string]spec.LoadStep{},
					On:      map[string]spec.FlowOutcome{},
					Outcome: &none,
				}
			}
		}
	}

	for name, flow := range sl.Flows {
		out[name] = flow
	}
	return out
}

func buildCrudFlow(sl *spec.Slice, verb string) *spec.FlowDefinition {
	commit := spec.CommitNone
	switch verb {
	case "create":
		commit = spec.CommitInsert
	case "update":
		commit = spec.CommitUpdate
	case "upsert":
		commit = spec.CommitUpsert
	case "delete":
		commit = spec.CommitDelete
	}
	initialState := ""
	if verb == "create" && sl.State != nil {
		initialState = sl.State.Initial
	}
	outcome := spec.FlowOutcome{ToState: initialState, Commit: commit}
	return &spec.FlowDefinition{
		Name:    verb,
		Load:    map[string]spec.LoadStep{},
		On:      map[string]spec.FlowOutcome{},
		Outcome: &outcome,
	}
}
