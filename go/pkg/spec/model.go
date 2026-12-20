package spec

import (
	"strings"
	"time"
)

// Document holds a parsed OpenAPI 3.1 contract together with its x-portloom v1.0 extension,
// resolved upstream OpenAPI specs, and the raw JSON-compatible document tree.
type Document struct {
	OpenAPI           string
	Title             string
	Version           string
	Extension         Extension
	ComponentSchemas  map[string]*PortableSchema
	ComponentOrder    []string
	PathOperations    []PathOperation
	UpstreamDocuments map[string]*UpstreamDocument
	Raw               map[string]any
}

// ResolveSchemaRef resolves "#/components/schemas/<name>", "#/x-portloom/types/<name>",
// bare component schema names, or "<upstream>:<schemaName>".
func (d *Document) ResolveSchemaRef(ref string) *PortableSchema {
	if ref == "" {
		return nil
	}
	if strings.HasPrefix(ref, "#/components/schemas/") {
		name := strings.TrimPrefix(ref, "#/components/schemas/")
		return d.ComponentSchemas[name]
	}
	if strings.HasPrefix(ref, "#/x-portloom/types/") {
		name := strings.TrimPrefix(ref, "#/x-portloom/types/")
		return d.Extension.Types[name]
	}
	if idx := strings.IndexByte(ref, ':'); idx > 0 {
		upName := ref[:idx]
		schemaName := ref[idx+1:]
		if up := d.UpstreamDocuments[upName]; up != nil {
			return up.ComponentSchemas[schemaName]
		}
		return nil
	}
	if s := d.ComponentSchemas[ref]; s != nil {
		return s
	}
	return d.Extension.Types[ref]
}

// ExtractSchemaName strips any JSON pointer prefix from a schema reference.
func ExtractSchemaName(ref string) string {
	if strings.HasPrefix(ref, "#/components/schemas/") {
		return strings.TrimPrefix(ref, "#/components/schemas/")
	}
	if strings.HasPrefix(ref, "#/x-portloom/types/") {
		return strings.TrimPrefix(ref, "#/x-portloom/types/")
	}
	if idx := strings.IndexByte(ref, ':'); idx > 0 {
		return ref[idx+1:]
	}
	return ref
}

// PortableSchema models the language-neutral JSON Schema Draft 2020-12 subset.
type PortableSchema struct {
	Ref                  string
	Type                 string
	Nullable             bool
	Format               string
	Description          string
	Enum                 []string
	Minimum              *float64
	Maximum              *float64
	MinLength            *int
	MaxLength            *int
	MinItems             *int
	MaxItems             *int
	UniqueItems          bool
	Pattern              string
	Items                *PortableSchema
	Required             []string
	AdditionalProperties any // bool, *PortableSchema, or nil
	Properties           map[string]*PortableSchema
	PropertyOrder        []string
	FromPath             string
	ConverterHook        string
	Filter               *FilterRule
}

// HasRequired returns true if prop is listed in Required.
func (s *PortableSchema) HasRequired(prop string) bool {
	if s == nil {
		return false
	}
	for _, r := range s.Required {
		if r == prop {
			return true
		}
	}
	return false
}

// EffectiveType returns Type, defaulting to "object" when Properties are defined.
func (s *PortableSchema) EffectiveType() string {
	if s == nil {
		return ""
	}
	if s.Type != "" {
		return s.Type
	}
	if len(s.Properties) > 0 {
		return "object"
	}
	return ""
}

// FilterRule represents x-portloom.filter metadata on a search filter schema property.
type FilterRule struct {
	Field         string
	Op            string
	PredicateHook string
}

// Extension represents the root x-portloom v1.0 block.
type Extension struct {
	Version    string
	Context    map[string]ContextSlot
	Types      map[string]*PortableSchema
	TypeOrder  []string
	Templates  map[string]FlowDefinition
	Upstreams  map[string]Upstream
	Channels   map[string]Channel
	Slices     map[string]*Slice
	SliceOrder []string
	Triggers   Triggers
}

// ContextSlot defines an entry under x-portloom.context.
type ContextSlot struct {
	Name         string
	Schema       *PortableSchema
	Source       string
	ProviderHook string
	Required     bool
}

// Upstream defines an outbound HTTP service dependency.
type Upstream struct {
	Name        string
	Spec        string
	AuthProfile string
	Resilience  *ResiliencePolicy
}

// ResiliencePolicy defines timeout, retry, and circuit-breaker parameters.
type ResiliencePolicy struct {
	Timeout time.Duration
	Retry   *RetryPolicy
}

// RetryPolicy configures bounded retries.
type RetryPolicy struct {
	MaxAttempts  int
	Backoff      string // fixed | exponential | exponential-jitter
	InitialDelay time.Duration
}

// Channel defines an async messaging channel.
type Channel struct {
	Name       string
	Kind       string // event-stream | command-queue
	Envelope   string // cloudevents-1.0 | raw
	Guaranteed string // outbox | direct
}

// Projection is Primitive 1: structural mapping between schemas.
type Projection struct {
	FromSchema string
	Include    []string
	Exclude    []string
	AddFields  map[string]*PortableSchema
	AddOrder   []string
	Traits     []string
	Map        map[string]FieldMapping
}

// IsUpstreamSchemaRef reports whether FromSchema uses "<upstream>:<schema>" syntax.
func (p Projection) IsUpstreamSchemaRef() bool {
	return strings.Contains(p.FromSchema, ":") && !strings.HasPrefix(p.FromSchema, "#/")
}

// UpstreamName returns the upstream prefix when IsUpstreamSchemaRef is true.
func (p Projection) UpstreamName() string {
	idx := strings.IndexByte(p.FromSchema, ':')
	if idx <= 0 {
		return ""
	}
	return p.FromSchema[:idx]
}

// UpstreamSchemaName returns the schema suffix when IsUpstreamSchemaRef is true.
func (p Projection) UpstreamSchemaName() string {
	idx := strings.IndexByte(p.FromSchema, ':')
	if idx <= 0 {
		return p.FromSchema
	}
	return p.FromSchema[idx+1:]
}

// FieldMapping describes one entry under projection.map.
type FieldMapping struct {
	Target        string
	From          string
	Fields        []string
	Ignore        bool
	DefaultValue  any
	ConverterHook string
}

// Slice groups a domain model, its adapter binding, optional FSM state, templates, and flows.
type Slice struct {
	Name       string
	Key        string
	Templates  []string
	Model      Projection
	Relational *RelationalBinding
	Document   *DocumentBinding
	HTTP       *HTTPBinding
	State      *SliceState
	Flows      map[string]*FlowDefinition
	FlowOrder  []string
}

// RelationalBinding is Primitive 2 (relational flavor).
type RelationalBinding struct {
	Table                 string
	PrimaryKey            string
	OptimisticLockEnabled bool
	OptimisticLockColumn  string
	Columns               map[string]RelationalColumnRule
	Children              map[string]RelationalChildTable
	ChildOrder            []string
}

// RelationalColumnRule customizes column name, FK reference, length, or decimal precision/scale.
type RelationalColumnRule struct {
	Column        string
	References    string
	Length        *int
	Precision     *int
	Scale         *int
	Nullable      *bool
	Unique        *bool
	ConverterHook string
}

// RelationalChildTable describes an owned 1:N child table.
type RelationalChildTable struct {
	FieldName  string
	Table      string
	ForeignKey string
	OrderBy    string
}

// DocumentBinding is Primitive 2 (document flavor).
type DocumentBinding struct {
	Collection     string
	DocumentID     string
	PartitionKey   string
	OptimisticLock bool
	SchemaVersion  int
	Upcasters      map[int]string
	TTLField       string
	Projection     Projection
}

// HTTPBinding is Primitive 2 (http flavor covering both remote resources and RPC exchanges).
type HTTPBinding struct {
	Upstream  string
	CacheTTL  time.Duration
	ErrorHook string
	Ops       map[string]*HTTPOp
	OpOrder   []string
}

// HTTPOp defines one outbound HTTP operation inside binding.http.ops.
type HTTPOp struct {
	Name               string
	OperationID        string
	Method             string
	Path               string
	IdempotencyKeyFrom string
	Request            Projection
	Response           Projection
}

// SliceState turns flows with when.stateIn/toState into a verified finite state machine.
type SliceState struct {
	Field    string
	Initial  string
	Terminal []string
}

// IsTerminal reports whether state is declared terminal.
func (s *SliceState) IsTerminal(state string) bool {
	if s == nil {
		return false
	}
	for _, t := range s.Terminal {
		if t == state {
			return true
		}
	}
	return false
}

// FlowRef identifies "<slice>.<flow>".
type FlowRef struct {
	Slice string
	Flow  string
}

// String formats FlowRef as "<slice>.<flow>".
func (r FlowRef) String() string {
	return r.Slice + "." + r.Flow
}

// ParseFlowRef splits "<slice>.<flow>".
func ParseFlowRef(raw string) FlowRef {
	idx := strings.IndexByte(raw, '.')
	if idx <= 0 || idx == len(raw)-1 {
		return FlowRef{Slice: raw}
	}
	return FlowRef{Slice: raw[:idx], Flow: raw[idx+1:]}
}

// CommitMode defines persistence behavior for a flow outcome.
type CommitMode string

const (
	CommitNone   CommitMode = "none"
	CommitInsert CommitMode = "insert"
	CommitUpdate CommitMode = "update"
	CommitUpsert CommitMode = "upsert"
	CommitDelete CommitMode = "delete"
)

// FlowDefinition is Primitive 3: universal 5-step execution unit.
type FlowDefinition struct {
	Name            string
	Input           Projection
	When            FlowWhen
	Load            map[string]LoadStep
	LoadOrder       []string
	Decide          string
	On              map[string]FlowOutcome
	OnOrder         []string
	Outcome         *FlowOutcome
	OutOverrideHook string
}

// IsDecisionFlow reports whether this flow branches via decide/on.
func (f *FlowDefinition) IsDecisionFlow() bool {
	return f != nil && f.Decide != ""
}

// HasStateIn reports whether when.stateIn restricts valid source states.
func (f *FlowDefinition) HasStateIn() bool {
	return f != nil && len(f.When.StateIn) > 0
}

// EffectiveOutcome returns the direct Outcome, or a default none outcome.
func (f *FlowDefinition) EffectiveOutcome() FlowOutcome {
	if f != nil && f.Outcome != nil {
		return *f.Outcome
	}
	return FlowOutcome{Commit: CommitNone}
}

// IsCreationFlow reports whether a flow creates a new aggregate instance.
func (f *FlowDefinition) IsCreationFlow(state *SliceState) bool {
	if f == nil {
		return false
	}
	if !f.HasStateIn() && f.EffectiveOutcome().Commit == CommitInsert {
		return true
	}
	return state != nil && !f.HasStateIn() && f.EffectiveOutcome().ToState == state.Initial && f.EffectiveOutcome().Commit != CommitNone
}

// ContainsState reports whether state appears in when.stateIn.
func (f *FlowDefinition) ContainsState(state string) bool {
	for _, s := range f.When.StateIn {
		if s == state {
			return true
		}
	}
	return false
}

// FlowWhen configures preconditions and optional UI blockedReason.
type FlowWhen struct {
	StateIn       []string
	Guards        []string
	BlockedReason string
}

// LoadStep configures one concurrent context load call.
type LoadStep struct {
	Slot      string
	Call      FlowRef
	InputFrom string
	Required  bool
}

// FlowOutcome defines state transition, mutation, commit mode, and emitted events.
type FlowOutcome struct {
	ToState string
	Mutator string
	Commit  CommitMode
	Emit    []EmitStep
}

// EmitStep describes a domain event appended atomically to the outbox.
type EmitStep struct {
	Channel         string
	EventType       string
	OrderingKeyFrom string
	Projection      Projection
	ProjectorHook   string
}

// Triggers is Primitive 4 (non-HTTP inbound triggers).
type Triggers struct {
	Messages []MessageTrigger
	Timers   []TimerTrigger
}

// MessageTrigger subscribes a flow to an async channel eventType.
type MessageTrigger struct {
	ID                string
	Channel           string
	EventType         string
	IdempotentBy      string
	Resilience        *ResiliencePolicy
	DeadLetterChannel string
	Target            TriggerTarget
}

// TimerTrigger arms a transactional timer for matching aggregate states.
type TimerTrigger struct {
	ID       string
	InStates []string
	After    time.Duration
	HasAfter bool
	AtField  string
	Repeat   *TimerRepeat
	Target   TriggerTarget
}

// TimerRepeat configures recurring timer firing.
type TimerRepeat struct {
	Every          time.Duration
	MaxOccurrences *int
}

// TriggerTarget points to a canonical <slice>.<flow>.
type TriggerTarget struct {
	Flow       FlowRef
	KeyFrom    string
	Projection Projection
}

// PathOperation represents one OpenAPI path/method declaring x-portloom.
type PathOperation struct {
	Path                string
	Method              string
	OperationID         string
	Binding             OperationBinding
	RequiredScopes      []string
	HasSecurity         bool
	RequestSchemaRef    string
	RequestRequired     bool
	ResponseSchemaRef   string
	SuccessStatus       int
	PathParamSchemas    map[string]*PortableSchema
	RawOperation        map[string]any
	SearchFilterSchemas map[string]*PortableSchema
}

// OperationBinding represents paths.<path>.<method>.x-portloom.
type OperationBinding struct {
	Flow                FlowRef
	KeyParam            string
	MaxPageSize         int
	DefaultSort         *DefaultSort
	IncludeAllowedFlows bool
}

// DefaultSort specifies default ORDER BY field and direction.
type DefaultSort struct {
	Field     string
	Direction string
}

// UpstreamDocument stores operations and schemas loaded from an upstream OpenAPI file.
type UpstreamDocument struct {
	OperationsByID   map[string]UpstreamOperation
	ComponentSchemas map[string]*PortableSchema
}

// UpstreamOperation stores method and path for one upstream operationId.
type UpstreamOperation struct {
	OperationID string
	Method      string
	Path        string
}
