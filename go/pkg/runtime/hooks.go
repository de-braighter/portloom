package runtime

import (
	"fmt"
	"sort"

	"portloom.dev/portloom-go/pkg/spec"
	"portloom.dev/portloom-go/pkg/validator"
)

// GuardFunc validates an aggregate map without side effects.
type GuardFunc func(aggregate map[string]any) error

// DeciderFunc evaluates a pure decision returning a discrete outcome string.
type DeciderFunc func(aggregate map[string]any, loadedSlots map[string]map[string]any) (string, error)

// MutatorFunc applies a pure transformation to an aggregate map.
type MutatorFunc func(aggregate map[string]any) (map[string]any, error)

// ConverterFunc converts bidirectionally between wire fields (ToRight) and domain value objects (ToLeft).
type ConverterFunc struct {
	ToRight func(fields map[string]any) (map[string]any, error)
	ToLeft  func(value map[string]any) (map[string]any, error)
}

// HookRegistry stores typed hook adapters registered by generated wiring code (zero reflection).
type HookRegistry struct {
	guards          map[string]GuardFunc
	deciders        map[string]DeciderFunc
	deciderOutcomes map[string][]string
	mutators        map[string]MutatorFunc
	converters      map[string]ConverterFunc
}

// NewHookRegistry creates an empty HookRegistry.
func NewHookRegistry() *HookRegistry {
	return &HookRegistry{
		guards:          make(map[string]GuardFunc),
		deciders:        make(map[string]DeciderFunc),
		deciderOutcomes: make(map[string][]string),
		mutators:        make(map[string]MutatorFunc),
		converters:      make(map[string]ConverterFunc),
	}
}

func (r *HookRegistry) RegisterGuard(id string, fn GuardFunc) {
	r.guards[id] = fn
}

func (r *HookRegistry) RegisterDecider(id string, outcomes []string, fn DeciderFunc) {
	r.deciders[id] = fn
	r.deciderOutcomes[id] = append([]string(nil), outcomes...)
}

func (r *HookRegistry) RegisterMutator(id string, fn MutatorFunc) {
	r.mutators[id] = fn
}

func (r *HookRegistry) RegisterConverter(id string, conv ConverterFunc) {
	r.converters[id] = conv
}

func (r *HookRegistry) Guard(id string) (GuardFunc, bool) {
	fn, ok := r.guards[id]
	return fn, ok
}

func (r *HookRegistry) Decider(id string) (DeciderFunc, bool) {
	fn, ok := r.deciders[id]
	return fn, ok
}

func (r *HookRegistry) Mutator(id string) (MutatorFunc, bool) {
	fn, ok := r.mutators[id]
	return fn, ok
}

func (r *HookRegistry) Converter(id string) (ConverterFunc, bool) {
	c, ok := r.converters[id]
	return c, ok
}

// ValidateAgainst ensures all required hooks exist and all decider outcomes are exhaustive against YAML on:.
func (r *HookRegistry) ValidateAgainst(doc *spec.Document) error {
	var missing []string
	for _, slName := range doc.Extension.SliceOrder {
		sl := doc.Extension.Slices[slName]
		for _, fm := range sl.Model.Map {
			if fm.ConverterHook != "" {
				if _, ok := r.converters[fm.ConverterHook]; !ok {
					missing = append(missing, "converter:"+fm.ConverterHook)
				}
			}
		}
		for _, flow := range ExpandSliceFlows(sl, doc.Extension.Templates) {
			for _, g := range flow.When.Guards {
				if _, ok := r.guards[g]; !ok {
					missing = append(missing, "guard:"+g)
				}
			}
			if flow.Decide != "" {
				if _, ok := r.deciders[flow.Decide]; !ok {
					missing = append(missing, "decider:"+flow.Decide)
				} else if outcomes, hasMeta := r.deciderOutcomes[flow.Decide]; hasMeta {
					if err := validator.CheckOutcomeExhaustiveness(sl.Name, flow.Name, outcomes, flow.On); err != nil {
						return err
					}
				}
			}
			if flow.Outcome != nil && flow.Outcome.Mutator != "" {
				if _, ok := r.mutators[flow.Outcome.Mutator]; !ok {
					missing = append(missing, "mutator:"+flow.Outcome.Mutator)
				}
			}
			for _, branch := range flow.On {
				if branch.Mutator != "" {
					if _, ok := r.mutators[branch.Mutator]; !ok {
						missing = append(missing, "mutator:"+branch.Mutator)
					}
				}
			}
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		return fmt.Errorf("missing registered Portloom hook(s): %v", missing)
	}
	return nil
}
