package uiclient

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

// UISpec models Portloom ui.portloom.yaml v1.0 (4 primitives + workspace macros).
type UISpec struct {
	Version              string                    `yaml:"version"`
	Contract             string                    `yaml:"contract"`
	DefaultRoute         string                    `yaml:"defaultRoute"`
	UnauthenticatedRoute string                    `yaml:"unauthenticatedRoute"`
	Navigation           []NavigationItem          `yaml:"navigation"`
	Schemas              map[string]SchemaHint     `yaml:"schemas"`
	Pages                map[string]PageDefinition `yaml:"pages"`
	Workspaces           map[string]WorkspaceMacro `yaml:"workspaces"`
}

// NavigationItem defines a sidebar or shell navigation entry.
type NavigationItem struct {
	LabelKey      string           `yaml:"labelKey"`
	Icon          string           `yaml:"icon"`
	To            string           `yaml:"to"`
	RequiredScope string           `yaml:"requiredScope"`
	Children      []NavigationItem `yaml:"children"`
}

// SchemaHint provides global field widget overrides and label templates.
type SchemaHint struct {
	LabelTemplate string               `yaml:"labelTemplate"`
	Fields        map[string]FieldHint `yaml:"fields"`
}

// LookupHint binds a foreign-key field to a lookup schema and search operation.
type LookupHint struct {
	Schema            string `yaml:"schema"`
	SearchOperationID string `yaml:"searchOperationId"`
	ValueField        string `yaml:"valueField"`
}

// FieldHint configures presentation for a single schema field.
type FieldHint struct {
	LabelKey       string            `yaml:"labelKey"`
	PlaceholderKey string            `yaml:"placeholderKey"`
	HelpKey        string            `yaml:"helpKey"`
	Widget         string            `yaml:"widget"`
	Hidden         bool              `yaml:"hidden"`
	ReadOnly       bool              `yaml:"readOnly"`
	Autocomplete   string            `yaml:"autocomplete"`
	CurrencyField  string            `yaml:"currencyField"`
	Lookup         *LookupHint       `yaml:"lookup"`
	Tones          map[string]string `yaml:"tones"`
	Columns        []string          `yaml:"columns"`
	VisibleWhen    *ConditionRule    `yaml:"visibleWhen"`
	RequiredWhen   *ConditionRule    `yaml:"requiredWhen"`
	CustomHook     string            `yaml:"customHook"`
}

// ConditionRule evaluates a field predicate against current scope data.
type ConditionRule struct {
	Field     string `yaml:"field"`
	Equals    any    `yaml:"equals"`
	HasEquals bool   `yaml:"-"`
	NotEquals any    `yaml:"notEquals"`
	HasNotEq  bool   `yaml:"-"`
	In        []any  `yaml:"in"`
	IsPresent *bool  `yaml:"isPresent"`
}

// UnmarshalYAML preserves explicit presence of equals/notEquals including false, 0, or null.
func (c *ConditionRule) UnmarshalYAML(value *yaml.Node) error {
	var raw map[string]yaml.Node
	if err := value.Decode(&raw); err != nil {
		return err
	}
	if n, ok := raw["field"]; ok {
		if err := n.Decode(&c.Field); err != nil {
			return err
		}
	}
	if n, ok := raw["equals"]; ok {
		c.HasEquals = true
		if err := n.Decode(&c.Equals); err != nil {
			return err
		}
	}
	if n, ok := raw["notEquals"]; ok {
		c.HasNotEq = true
		if err := n.Decode(&c.NotEquals); err != nil {
			return err
		}
	}
	if n, ok := raw["in"]; ok {
		if err := n.Decode(&c.In); err != nil {
			return err
		}
	}
	if n, ok := raw["isPresent"]; ok {
		var b bool
		if err := n.Decode(&b); err != nil {
			return err
		}
		c.IsPresent = &b
	}
	return nil
}

// FieldGroup organizes fields into titled sections with column layout.
type FieldGroup struct {
	TitleKey    string         `yaml:"titleKey"`
	Columns     int            `yaml:"columns"`
	VisibleWhen *ConditionRule `yaml:"visibleWhen"`
	Fields      []string       `yaml:"fields"`
}

// FlowUxHint decorates an FSM flow button/dialog.
type FlowUxHint struct {
	LabelKey   string `yaml:"labelKey"`
	Tone       string `yaml:"tone"`
	Shortcut   string `yaml:"shortcut"`
	ConfirmKey string `yaml:"confirmKey"`
	Variant    string `yaml:"variant"`
}

// NavigateReaction describes a client-side route navigation target.
type NavigateReaction struct {
	To            string            `yaml:"to"`
	ToReturnUrlOr string            `yaml:"toReturnUrlOr"`
	Params        map[string]string `yaml:"params"`
}

// Reaction runs after an act or select event succeeds.
type Reaction struct {
	Effect     string              `yaml:"effect"`
	EffectHook string              `yaml:"effectHook"`
	SetState   string              `yaml:"setState"`
	OpenDialog string              `yaml:"openDialog"`
	ToastKey   string              `yaml:"toastKey"`
	ToastTone  string              `yaml:"toastTone"`
	Navigate   *NavigateReaction   `yaml:"navigate"`
	SwitchOn   string              `yaml:"switchOn"`
	Cases      map[string]Reaction `yaml:"cases"`
}

// BlockLink describes a navigational link inside a links content block.
type BlockLink struct {
	LabelKey     string `yaml:"labelKey"`
	To           string `yaml:"to"`
	ExternalHref string `yaml:"externalHref"`
	OpenDialog   string `yaml:"openDialog"`
}

// BlockAction binds a custom block callback or per-item action to an operationId.
type BlockAction struct {
	OperationID string         `yaml:"operationId"`
	LabelKey    string         `yaml:"labelKey"`
	Tone        string         `yaml:"tone"`
	Shortcut    string         `yaml:"shortcut"`
	ConfirmKey  string         `yaml:"confirmKey"`
	VisibleWhen *ConditionRule `yaml:"visibleWhen"`
	OnSuccess   *Reaction      `yaml:"onSuccess"`
}

// Block represents one of the four orthogonal Portloom UI blocks.
type Block struct {
	Slot             string                 `yaml:"slot"`
	InStates         []string               `yaml:"inStates"`
	VisibleWhen      *ConditionRule         `yaml:"visibleWhen"`
	Kind             string                 `yaml:"kind"` // content | view | act | custom
	Variant          string                 `yaml:"variant"`
	TitleKey         string                 `yaml:"titleKey"`
	SubtitleKey      string                 `yaml:"subtitleKey"`
	Tone             string                 `yaml:"tone"`
	Media            string                 `yaml:"media"`
	MarkdownRef      string                 `yaml:"markdownRef"`
	TextKey          string                 `yaml:"textKey"`
	TextTemplate     string                 `yaml:"textTemplate"`
	Links            []BlockLink            `yaml:"links"`
	OperationID      string                 `yaml:"operationId"`
	AllowedFlowsFrom string                 `yaml:"allowedFlowsFrom"`
	FlowUx           map[string]FlowUxHint  `yaml:"flowUx"`
	Shortcut         string                 `yaml:"shortcut"`
	DataFrom         string                 `yaml:"dataFrom"`
	SelectedIDFrom   string                 `yaml:"selectedIdFrom"`
	OnSelect         *Reaction              `yaml:"onSelect"`
	Schema           string                 `yaml:"schema"`
	Layout           string                 `yaml:"layout"`
	Columns          []string               `yaml:"columns"`
	QuickFilters     []string               `yaml:"quickFilters"`
	FixedFilter      map[string]string      `yaml:"fixedFilter"`
	Sections         []FieldGroup           `yaml:"sections"`
	Fields           map[string]FieldHint   `yaml:"fields"`
	SubmitLabelKey   string                 `yaml:"submitLabelKey"`
	ConfirmKey       string                 `yaml:"confirmKey"`
	OnSuccess        *Reaction              `yaml:"onSuccess"`
	CustomHook       string                 `yaml:"customHook"`
	Inputs           map[string]string      `yaml:"inputs"`
	Actions          map[string]BlockAction `yaml:"actions"`
}

// PageStateSpec defines a page-local finite state machine.
type PageStateSpec struct {
	Initial string   `yaml:"initial"`
	Values  []string `yaml:"values"`
}

// PageLoadSpec configures an operation executed when entering/refreshing a page.
type PageLoadSpec struct {
	OperationID string            `yaml:"operationId"`
	Params      map[string]string `yaml:"params"`
	Required    *bool             `yaml:"required"`
	LiveRefresh bool              `yaml:"liveRefresh"`
}

// IsRequired returns whether the load must succeed (defaults to true).
func (p PageLoadSpec) IsRequired() bool {
	if p.Required == nil {
		return true
	}
	return *p.Required
}

// DialogDefinition describes a modal or drawer dialog owned by a page.
type DialogDefinition struct {
	TitleKey     string  `yaml:"titleKey"`
	Presentation string  `yaml:"presentation"`
	Blocks       []Block `yaml:"blocks"`
}

// PageDefinition models a free or desugared Portloom page.
type PageDefinition struct {
	Key            string                      `yaml:"-"`
	Route          string                      `yaml:"route"`
	TitleKey       string                      `yaml:"titleKey"`
	Access         string                      `yaml:"access"` // public | anonymous-only | authenticated
	RequiredScopes []string                    `yaml:"requiredScopes"`
	Shell          string                      `yaml:"shell"`
	States         *PageStateSpec              `yaml:"states"`
	Load           map[string]PageLoadSpec     `yaml:"load"`
	Blocks         []Block                     `yaml:"blocks"`
	Dialogs        map[string]DialogDefinition `yaml:"dialogs"`
}

// EffectiveAccess returns the resolved access policy (default authenticated).
func (p PageDefinition) EffectiveAccess() string {
	if p.Access == "" {
		return "authenticated"
	}
	return p.Access
}

// EffectiveShell returns the resolved layout shell (default app-workspace).
func (p PageDefinition) EffectiveShell() string {
	if p.Shell == "" {
		return "app-workspace"
	}
	return p.Shell
}

// RelatedWorkspace declares a master-detail child table on a desugared detail page.
type RelatedWorkspace struct {
	TitleKey          string            `yaml:"titleKey"`
	Schema            string            `yaml:"schema"`
	SearchOperationID string            `yaml:"searchOperationId"`
	Columns           []string          `yaml:"columns"`
	FixedFilter       map[string]string `yaml:"fixedFilter"`
}

// WorkspaceMacro desugars into <name>List and <name>Detail standard pages.
type WorkspaceMacro struct {
	Access            string                `yaml:"access"`
	CreateVariant     string                `yaml:"createVariant"`
	CreateLabelKey    string                `yaml:"createLabelKey"`
	BasePath          string                `yaml:"basePath"`
	Schema            string                `yaml:"schema"`
	RequiredScope     string                `yaml:"requiredScope"`
	LiveRefresh       *bool                 `yaml:"liveRefresh"`
	SearchOperationID string                `yaml:"searchOperationId"`
	ReadOperationID   string                `yaml:"readOperationId"`
	CreateOperationID string                `yaml:"createOperationId"`
	Columns           []string              `yaml:"columns"`
	QuickFilters      []string              `yaml:"quickFilters"`
	Sections          []FieldGroup          `yaml:"sections"`
	Related           []RelatedWorkspace    `yaml:"related"`
	FlowUx            map[string]FlowUxHint `yaml:"flowUx"`
}

// OpenAPIDoc holds the subset of OpenAPI 3.1 required for runtime requests and schema validation.
type OpenAPIDoc struct {
	OpenAPI    string                                 `yaml:"openapi"`
	Info       OpenAPIInfo                            `yaml:"info"`
	Paths      map[string]map[string]OpenAPIOperation `yaml:"paths"`
	Components OpenAPIComponents                      `yaml:"components"`
}

type OpenAPIInfo struct {
	Title   string `yaml:"title"`
	Version string `yaml:"version"`
}

type OpenAPIComponents struct {
	Schemas map[string]*OpenAPISchema `yaml:"schemas"`
}

type OpenAPIOperation struct {
	OperationID string                     `yaml:"operationId"`
	Security    []map[string][]string      `yaml:"security"`
	Parameters  []OpenAPIParameter         `yaml:"parameters"`
	RequestBody *OpenAPIRequestBody        `yaml:"requestBody"`
	Responses   map[string]OpenAPIResponse `yaml:"responses"`
}

type OpenAPIParameter struct {
	Name     string         `yaml:"name"`
	In       string         `yaml:"in"`
	Required bool           `yaml:"required"`
	Schema   *OpenAPISchema `yaml:"schema"`
}

type OpenAPIRequestBody struct {
	Required bool                        `yaml:"required"`
	Content  map[string]OpenAPIMediaType `yaml:"content"`
}

type OpenAPIResponse struct {
	Description string                      `yaml:"description"`
	Content     map[string]OpenAPIMediaType `yaml:"content"`
}

type OpenAPIMediaType struct {
	Schema *OpenAPISchema `yaml:"schema"`
}

type OpenAPISchema struct {
	Ref                  string                    `yaml:"$ref"`
	Type                 string                    `yaml:"type"`
	Format               string                    `yaml:"format"`
	Required             []string                  `yaml:"required"`
	Properties           map[string]*OpenAPISchema `yaml:"properties"`
	Items                *OpenAPISchema            `yaml:"items"`
	Enum                 []any                     `yaml:"enum"`
	Pattern              string                    `yaml:"pattern"`
	MinLength            *int                      `yaml:"minLength"`
	MaxLength            *int                      `yaml:"maxLength"`
	MinItems             *int                      `yaml:"minItems"`
	Minimum              *float64                  `yaml:"minimum"`
	AdditionalProperties any                       `yaml:"additionalProperties"`
}

// OperationSpec indexes an OpenAPI operation by operationId.
type OperationSpec struct {
	OperationID    string
	Method         string
	Path           string
	PathParams     []string
	RequiredScopes []string
	RequestSchema  *OpenAPISchema
	RequestReq     bool
	ResponseSchema *OpenAPISchema
	SuccessStatus  int
}

// ContractBundle aggregates parsed UI specification, OpenAPI document, and desugared pages.
type ContractBundle struct {
	BaseDir     string
	UIPath      string
	OpenAPIPath string
	UI          UISpec
	OpenAPI     OpenAPIDoc
	Pages       map[string]PageDefinition
	PageOrder   []string
	Operations  map[string]OperationSpec
	Markdown    map[string]string
}

// LoadContracts reads orders.ui.portloom.yaml and its referenced OpenAPI contract,
// desugars all workspaces deterministically, and caches referenced Markdown assets.
func LoadContracts(contractsDir string) (*ContractBundle, error) {
	uiPath := filepath.Join(contractsDir, "orders.ui.portloom.yaml")
	uiBytes, err := os.ReadFile(uiPath)
	if err != nil {
		return nil, fmt.Errorf("read ui contract %s: %w", uiPath, err)
	}
	var ui UISpec
	if err := yaml.Unmarshal(uiBytes, &ui); err != nil {
		return nil, fmt.Errorf("parse ui contract %s: %w", uiPath, err)
	}
	for name, ws := range ui.Workspaces {
		if ws.Access != "" && ws.Access != "public" && ws.Access != "authenticated" {
			return nil, fmt.Errorf("workspace %s: invalid access", name)
		}
		if ws.Access == "public" && ws.RequiredScope != "" {
			return nil, fmt.Errorf("workspace %s: public access cannot require scope", name)
		}
		if ws.CreateVariant != "" && ws.CreateVariant != "modal" {
			return nil, fmt.Errorf("workspace %s: native renderer does not support create variant %s", name, ws.CreateVariant)
		}
	}
	if ui.DefaultRoute == "" {
		ui.DefaultRoute = "/"
	}
	if ui.UnauthenticatedRoute == "" {
		ui.UnauthenticatedRoute = "/login"
	}

	oaPath := filepath.Clean(filepath.Join(contractsDir, filepath.FromSlash(ui.Contract)))
	oaBytes, err := os.ReadFile(oaPath)
	if err != nil {
		return nil, fmt.Errorf("read openapi contract %s: %w", oaPath, err)
	}
	var oa OpenAPIDoc
	if err := yaml.Unmarshal(oaBytes, &oa); err != nil {
		return nil, fmt.Errorf("parse openapi contract %s: %w", oaPath, err)
	}

	bundle := &ContractBundle{
		BaseDir:     contractsDir,
		UIPath:      uiPath,
		OpenAPIPath: oaPath,
		UI:          ui,
		OpenAPI:     oa,
		Pages:       make(map[string]PageDefinition),
		Operations:  make(map[string]OperationSpec),
		Markdown:    make(map[string]string),
	}
	bundle.indexOperations()
	bundle.desugarPages()
	bundle.loadMarkdownRefs()
	return bundle, nil
}

// ResolveSchema follows local #/components/schemas/<Name> references.
func (b *ContractBundle) ResolveSchema(s *OpenAPISchema) *OpenAPISchema {
	if s == nil {
		return nil
	}
	cur := s
	for depth := 0; depth < 8 && cur != nil && cur.Ref != ""; depth++ {
		name := strings.TrimPrefix(cur.Ref, "#/components/schemas/")
		next, ok := b.OpenAPI.Components.Schemas[name]
		if !ok {
			return cur
		}
		cur = next
	}
	return cur
}

// SchemaByName returns a top-level OpenAPI schema component by name.
func (b *ContractBundle) SchemaByName(name string) *OpenAPISchema {
	return b.OpenAPI.Components.Schemas[name]
}

// EffectiveFieldHint merges global schema field hints with optional block-local overrides.
func (b *ContractBundle) EffectiveFieldHint(schemaName, fieldName string, local map[string]FieldHint) FieldHint {
	var merged FieldHint
	if s, ok := b.UI.Schemas[schemaName]; ok {
		if g, ok := s.Fields[fieldName]; ok {
			merged = g
		}
	}
	if local != nil {
		if ov, ok := local[fieldName]; ok {
			if ov.LabelKey != "" {
				merged.LabelKey = ov.LabelKey
			}
			if ov.PlaceholderKey != "" {
				merged.PlaceholderKey = ov.PlaceholderKey
			}
			if ov.HelpKey != "" {
				merged.HelpKey = ov.HelpKey
			}
			if ov.Widget != "" {
				merged.Widget = ov.Widget
			}
			if ov.Hidden {
				merged.Hidden = true
			}
			if ov.ReadOnly {
				merged.ReadOnly = true
			}
			if ov.Autocomplete != "" {
				merged.Autocomplete = ov.Autocomplete
			}
			if ov.CurrencyField != "" {
				merged.CurrencyField = ov.CurrencyField
			}
			if ov.Lookup != nil {
				merged.Lookup = ov.Lookup
			}
			if len(ov.Tones) > 0 {
				merged.Tones = ov.Tones
			}
			if len(ov.Columns) > 0 {
				merged.Columns = ov.Columns
			}
			if ov.VisibleWhen != nil {
				merged.VisibleWhen = ov.VisibleWhen
			}
			if ov.RequiredWhen != nil {
				merged.RequiredWhen = ov.RequiredWhen
			}
			if ov.CustomHook != "" {
				merged.CustomHook = ov.CustomHook
			}
		}
	}
	return merged
}

// FieldTone resolves the semantic tone for a badge field value (fallback "neutral").
func (b *ContractBundle) FieldTone(schemaName, fieldName, value string) string {
	h := b.EffectiveFieldHint(schemaName, fieldName, nil)
	if h.Tones != nil {
		if tone, ok := h.Tones[value]; ok && tone != "" {
			return tone
		}
	}
	return "neutral"
}

// ReferencedOperations returns every operationId referenced by pages, desugared workspaces,
// dialogs, block actions, flowUx hints, and schema lookups.
func (b *ContractBundle) ReferencedOperations() []string {
	seen := map[string]struct{}{}
	add := func(id string) {
		if id != "" {
			seen[id] = struct{}{}
		}
	}
	for _, s := range b.UI.Schemas {
		for _, f := range s.Fields {
			if f.Lookup != nil {
				add(f.Lookup.SearchOperationID)
			}
		}
	}
	scanBlock := func(blk Block) {
		add(blk.OperationID)
		for opID := range blk.FlowUx {
			add(opID)
		}
		for _, a := range blk.Actions {
			add(a.OperationID)
		}
		for _, f := range blk.Fields {
			if f.Lookup != nil {
				add(f.Lookup.SearchOperationID)
			}
		}
	}
	for _, page := range b.Pages {
		for _, load := range page.Load {
			add(load.OperationID)
		}
		for _, blk := range page.Blocks {
			scanBlock(blk)
		}
		for _, dlg := range page.Dialogs {
			for _, blk := range dlg.Blocks {
				scanBlock(blk)
			}
		}
	}
	return sortedKeys(seen)
}

func (b *ContractBundle) indexOperations() {
	for path, methods := range b.OpenAPI.Paths {
		for method, op := range methods {
			if op.OperationID == "" {
				continue
			}
			spec := OperationSpec{
				OperationID:   op.OperationID,
				Method:        strings.ToUpper(method),
				Path:          path,
				SuccessStatus: 200,
			}
			for _, p := range op.Parameters {
				if p.In == "path" {
					spec.PathParams = append(spec.PathParams, p.Name)
				}
			}
			for _, sec := range op.Security {
				for _, scopes := range sec {
					spec.RequiredScopes = append(spec.RequiredScopes, scopes...)
				}
			}
			if op.RequestBody != nil {
				spec.RequestReq = op.RequestBody.Required
				if mt, ok := op.RequestBody.Content["application/json"]; ok {
					spec.RequestSchema = b.ResolveSchema(mt.Schema)
				}
			}
			for _, code := range []string{"200", "201", "204"} {
				if resp, ok := op.Responses[code]; ok {
					if code == "201" {
						spec.SuccessStatus = 201
					} else if code == "204" {
						spec.SuccessStatus = 204
					}
					if mt, ok := resp.Content["application/json"]; ok {
						spec.ResponseSchema = b.ResolveSchema(mt.Schema)
					}
					break
				}
			}
			b.Operations[op.OperationID] = spec
		}
	}
}

func (b *ContractBundle) desugarPages() {
	for _, key := range sortedKeys(b.UI.Pages) {
		p := b.UI.Pages[key]
		p.Key = key
		b.Pages[key] = p
		b.PageOrder = append(b.PageOrder, key)
	}
	for _, name := range sortedKeys(b.UI.Workspaces) {
		ws := b.UI.Workspaces[name]
		listKey := name + "List"
		detailKey := name + "Detail"
		liveRefresh := true
		if ws.LiveRefresh != nil {
			liveRefresh = *ws.LiveRefresh
		}
		access := ws.Access
		if access == "" {
			access = "authenticated"
		}
		createVariant := ws.CreateVariant
		if createVariant == "" {
			createVariant = "modal"
		}
		createTitle, createSubmit := name+".create.title", name+".create.submit"
		if ws.CreateLabelKey != "" {
			createTitle, createSubmit = ws.CreateLabelKey, ws.CreateLabelKey
		}
		createSlot := "header"
		if createVariant == "inline" {
			createSlot = "main"
		}
		var reqScopes []string
		if ws.RequiredScope != "" {
			reqScopes = []string{ws.RequiredScope}
		}

		listBlocks := []Block{
			{
				Slot:         "main",
				Kind:         "view",
				Variant:      "table",
				TitleKey:     name + ".list.title",
				Schema:       ws.Schema,
				OperationID:  ws.SearchOperationID,
				Columns:      slices.Clone(ws.Columns),
				QuickFilters: slices.Clone(ws.QuickFilters),
				OnSelect: &Reaction{
					Navigate: &NavigateReaction{
						To:     ws.BasePath + "/:id",
						Params: map[string]string{"id": "id"},
					},
				},
			},
		}
		listDialogs := map[string]DialogDefinition{}
		if ws.CreateOperationID != "" {
			listBlocks = append(listBlocks, Block{
				Slot:           createSlot,
				Kind:           "act",
				Variant:        createVariant,
				OperationID:    ws.CreateOperationID,
				TitleKey:       createTitle,
				SubmitLabelKey: createSubmit,
				Schema:         ws.Schema,
				OnSuccess: &Reaction{
					Effect:    "refresh-data",
					ToastKey:  name + ".create.success",
					ToastTone: "success",
				},
			})
			if createVariant == "modal" {
				listDialogs["create"] = DialogDefinition{
					TitleKey:     createTitle,
					Presentation: "modal",
					Blocks: []Block{
						{
							Slot:           "main",
							Kind:           "act",
							Variant:        "inline",
							OperationID:    ws.CreateOperationID,
							SubmitLabelKey: createSubmit,
							OnSuccess: &Reaction{
								Effect:    "close-dialog",
								ToastKey:  name + ".create.success",
								ToastTone: "success",
							},
						},
					},
				}
			}
		}
		listPage := PageDefinition{
			Key:            listKey,
			Route:          ws.BasePath,
			TitleKey:       name + ".list.pageTitle",
			Access:         access,
			RequiredScopes: reqScopes,
			Shell:          "app-workspace",
			Load: map[string]PageLoadSpec{
				"items": {
					OperationID: ws.SearchOperationID,
					LiveRefresh: liveRefresh,
				},
			},
			Blocks:  listBlocks,
			Dialogs: listDialogs,
		}

		detailBlocks := []Block{
			{
				Slot:     "main",
				Kind:     "view",
				Variant:  "detail",
				TitleKey: name + ".detail.title",
				Schema:   ws.Schema,
				DataFrom: "item",
				Sections: slices.Clone(ws.Sections),
			},
			{
				Slot:             "header",
				Kind:             "act",
				Variant:          "flow-bar",
				AllowedFlowsFrom: "item._allowedFlows",
				FlowUx:           ws.FlowUx,
			},
		}
		for _, rel := range ws.Related {
			detailBlocks = append(detailBlocks, Block{
				Slot:        "main",
				Kind:        "view",
				Variant:     "table",
				TitleKey:    rel.TitleKey,
				Schema:      rel.Schema,
				OperationID: rel.SearchOperationID,
				Columns:     slices.Clone(rel.Columns),
				FixedFilter: rel.FixedFilter,
			})
		}

		detailPage := PageDefinition{
			Key:            detailKey,
			Route:          ws.BasePath + "/:id",
			TitleKey:       name + ".detail.pageTitle",
			Access:         access,
			RequiredScopes: reqScopes,
			Shell:          "app-workspace",
			Load: map[string]PageLoadSpec{
				"item": {
					OperationID: ws.ReadOperationID,
					Params:      map[string]string{"id": "$params.id"},
					LiveRefresh: liveRefresh,
				},
			},
			Blocks: detailBlocks,
		}

		b.Pages[listKey] = listPage
		b.Pages[detailKey] = detailPage
		b.PageOrder = append(b.PageOrder, listKey, detailKey)
	}
}

func (b *ContractBundle) loadMarkdownRefs() {
	for _, page := range b.Pages {
		for _, blk := range page.Blocks {
			if blk.MarkdownRef == "" {
				continue
			}
			full := filepath.Clean(filepath.Join(b.BaseDir, filepath.FromSlash(blk.MarkdownRef)))
			data, err := os.ReadFile(full)
			if err == nil {
				b.Markdown[blk.MarkdownRef] = string(data)
			}
		}
	}
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}
