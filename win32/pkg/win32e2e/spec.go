package win32e2e

import (
	"fmt"
	"os"
	"path/filepath"

	"gopkg.in/yaml.v3"
	"portloom.dev/portloom-win32/pkg/uiclient"
)

// E2ESpec models orders.ui-e2e.portloom.yaml v1.0.
type E2ESpec struct {
	Version    string                       `yaml:"version"`
	UIContract string                       `yaml:"uiContract"`
	Locales    []string                     `yaml:"locales"`
	Viewports  map[string]ViewportSpec      `yaml:"viewports"`
	Actors     map[string]ActorSpec         `yaml:"actors"`
	Fixtures   map[string]any               `yaml:"fixtures"`
	Witnesses  WitnessesSpec                `yaml:"witnesses"`
	Journeys   map[string]JourneyDefinition `yaml:"journeys"`
}

type ViewportSpec struct {
	Width  int `yaml:"width"`
	Height int `yaml:"height"`
}

type ActorSpec struct {
	DisplayName string   `yaml:"displayName"`
	UserID      string   `yaml:"userId"`
	TenantID    string   `yaml:"tenantId"`
	Scopes      []string `yaml:"scopes"`
	Roles       []string `yaml:"roles"`
}

type WitnessesSpec struct {
	DefaultActor    string                      `yaml:"defaultActor"`
	RestrictedActor string                      `yaml:"restrictedActor"`
	Operations      map[string]OperationWitness `yaml:"operations"`
	Hooks           map[string]HookWitness      `yaml:"hooks"`
}

type OperationWitness struct {
	Input    any                          `yaml:"input"`
	Status   int                          `yaml:"status"`
	Response any                          `yaml:"response"`
	Expect   *UIExpectation               `yaml:"expect"`
	Variants map[string]OperationExchange `yaml:"variants"`
	Cases    map[string]OperationExchange `yaml:"cases"`
}

type OperationExchange struct {
	Input    any            `yaml:"input"`
	Status   int            `yaml:"status"`
	Response any            `yaml:"response"`
	Expect   *UIExpectation `yaml:"expect"`
}

type HookWitness struct {
	Value any             `yaml:"value"`
	Steps []AriaMicroStep `yaml:"steps"`
}

type AriaTarget struct {
	Role    string `yaml:"role"`
	Name    string `yaml:"name"`
	NameKey string `yaml:"nameKey"`
}

type AriaMicroStep struct {
	Fill       *AriaFill       `yaml:"fill"`
	Click      *AriaClick      `yaml:"click"`
	Press      *AriaPress      `yaml:"press"`
	ExpectAria *AriaExpectStep `yaml:"expectAria"`
}

type AriaFill struct {
	Target AriaTarget `yaml:"target"`
	Value  any        `yaml:"value"`
}

type AriaClick struct {
	Target AriaTarget `yaml:"target"`
}

type AriaPress struct {
	Key string `yaml:"key"`
}

type AriaExpectStep struct {
	Target       AriaTarget `yaml:"target"`
	Visible      *bool      `yaml:"visible"`
	Value        *string    `yaml:"value"`
	TextContains *string    `yaml:"textContains"`
	Invalid      *bool      `yaml:"invalid"`
}

type BadgeExpectation struct {
	Field string `yaml:"field"`
	Value string `yaml:"value"`
	Tone  string `yaml:"tone"`
}

type UIExpectation struct {
	Route        string            `yaml:"route"`
	PageKey      string            `yaml:"pageKey"`
	PageState    string            `yaml:"pageState"`
	ToastKey     string            `yaml:"toastKey"`
	ToastTone    string            `yaml:"toastTone"`
	AllowedFlows []string          `yaml:"allowedFlows"`
	HasAllowed   bool              `yaml:"-"`
	HiddenNav    []string          `yaml:"hiddenNav"`
	Badge        *BadgeExpectation `yaml:"badge"`
	FieldInvalid []string          `yaml:"fieldInvalid"`
}

func (e *UIExpectation) UnmarshalYAML(value *yaml.Node) error {
	var raw map[string]yaml.Node
	if err := value.Decode(&raw); err != nil {
		return err
	}
	if n, ok := raw["route"]; ok {
		_ = n.Decode(&e.Route)
	}
	if n, ok := raw["pageKey"]; ok {
		_ = n.Decode(&e.PageKey)
	}
	if n, ok := raw["pageState"]; ok {
		_ = n.Decode(&e.PageState)
	}
	if n, ok := raw["toastKey"]; ok {
		_ = n.Decode(&e.ToastKey)
	}
	if n, ok := raw["toastTone"]; ok {
		_ = n.Decode(&e.ToastTone)
	}
	if n, ok := raw["allowedFlows"]; ok {
		e.HasAllowed = true
		_ = n.Decode(&e.AllowedFlows)
	}
	if n, ok := raw["hiddenNav"]; ok {
		_ = n.Decode(&e.HiddenNav)
	}
	if n, ok := raw["badge"]; ok {
		_ = n.Decode(&e.Badge)
	}
	if n, ok := raw["fieldInvalid"]; ok {
		_ = n.Decode(&e.FieldInvalid)
	}
	return nil
}

type JourneyDefinition struct {
	Description      string            `yaml:"description"`
	StartActor       string            `yaml:"startActor"`
	VariantOverrides map[string]string `yaml:"variantOverrides"`
	Steps            []JourneyStep     `yaml:"steps"`
}

type JourneyStep struct {
	Goto   string         `yaml:"goto"`
	Act    *JourneyAct    `yaml:"act"`
	Filter map[string]any `yaml:"filter"`
	Hook   *JourneyHook   `yaml:"hook"`
	Expect *UIExpectation `yaml:"expect"`
}

type JourneyAct struct {
	OperationID string `yaml:"operationId"`
	Case        string `yaml:"case"`
	Input       any    `yaml:"input"`
	Confirm     string `yaml:"confirm"`
}

type JourneyHook struct {
	ID    string          `yaml:"id"`
	Steps []AriaMicroStep `yaml:"steps"`
}

// LoadE2ESpec loads and returns the parsed unmodified orders.ui-e2e.portloom.yaml.
func LoadE2ESpec(path string) (*E2ESpec, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read e2e spec %s: %w", path, err)
	}
	var spec E2ESpec
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		return nil, fmt.Errorf("parse e2e spec %s: %w", path, err)
	}
	return &spec, nil
}

// ResolveContractsDir resolves uiContract directory relative to the E2E YAML path.
func ResolveContractsDir(e2ePath string, spec *E2ESpec) string {
	uiPath := filepath.Clean(filepath.Join(filepath.Dir(e2ePath), filepath.FromSlash(spec.UIContract)))
	return filepath.Dir(uiPath)
}

// ResolvePayload resolves a fixture name reference or recursively expands `from: <fixture>` inheritance.
func (s *E2ESpec) ResolvePayload(val any) any {
	return s.resolvePayloadDepth(val, 0)
}

func (s *E2ESpec) resolvePayloadDepth(val any, depth int) any {
	if depth > 8 || val == nil {
		return val
	}
	switch v := val.(type) {
	case string:
		if fx, ok := s.Fixtures[v]; ok {
			return s.resolvePayloadDepth(fx, depth+1)
		}
		return v
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = s.resolvePayloadDepth(item, depth+1)
		}
		return out
	case map[string]any:
		out := map[string]any{}
		if parentName, ok := v["from"].(string); ok {
			if base, exists := s.Fixtures[parentName]; exists {
				if baseMap, ok := s.resolvePayloadDepth(base, depth+1).(map[string]any); ok {
					for bk, bv := range baseMap {
						out[bk] = uiclient.CloneMap(map[string]any{"v": bv})["v"]
					}
				}
			}
		}
		for k, item := range v {
			if k == "from" {
				continue
			}
			out[k] = s.resolvePayloadDepth(item, depth+1)
		}
		return out
	default:
		return v
	}
}
