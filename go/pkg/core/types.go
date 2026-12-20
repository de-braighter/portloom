package core

import "time"

// ExecutionContext carries caller identity, correlation, traceparent, security state, and optional If-Match version.
type ExecutionContext struct {
	Actor           map[string]any
	CorrelationID   string
	Traceparent     string
	IfMatch         *int64
	IsSystem        bool
	TimerID         string
	SecurityEnabled bool
}

// SystemContext creates an internal execution context without a user actor.
func SystemContext() ExecutionContext {
	return ExecutionContext{IsSystem: true}
}

// TimerContext creates an execution context for a firing state timer.
func TimerContext(timerID string) ExecutionContext {
	return ExecutionContext{IsSystem: true, TimerID: timerID}
}

// Versioned wraps a domain aggregate map alongside its optimistic lock version.
type Versioned struct {
	Value   map[string]any
	Version int64
}

// EventEnvelope carries a CloudEvents-compatible domain event persisted in the transactional outbox.
type EventEnvelope struct {
	EventID       string
	EventType     string
	Channel       string
	OrderingKey   string
	CorrelationID string
	Traceparent   string
	OccurredAt    time.Time
	Payload       map[string]any
}

// OutboxMessage wraps an EventEnvelope with relay state.
type OutboxMessage struct {
	Envelope  EventEnvelope
	Published bool
	Attempts  int
}

// ScheduledTimer mirrors a persistent FSM timer row in portloom_timers.
type ScheduledTimer struct {
	TimerID          string
	SliceName        string
	AggregateID      string
	TimerName        string
	FlowName         string
	InStates         []string
	DueAt            time.Time
	RepeatEvery      time.Duration
	HasRepeat        bool
	MaxOccurrences   *int
	OccurrencesFired int
	Cancelled        bool
	Completed        bool
}

// IsActive returns true when the timer is neither cancelled nor completed.
func (t ScheduledTimer) IsActive() bool {
	return !t.Cancelled && !t.Completed
}

// Cancel returns a cancelled copy of the timer.
func (t ScheduledTimer) Cancel() ScheduledTimer {
	t.Cancelled = true
	return t
}

// AfterFiring computes the next timer state after firing once.
func (t ScheduledTimer) AfterFiring() ScheduledTimer {
	nextCount := t.OccurrencesFired + 1
	canRepeat := t.HasRepeat && t.RepeatEvery > 0 && (t.MaxOccurrences == nil || nextCount < *t.MaxOccurrences)
	t.OccurrencesFired = nextCount
	if canRepeat {
		t.DueAt = t.DueAt.Add(t.RepeatEvery)
		t.Cancelled = false
		t.Completed = false
		return t
	}
	t.Cancelled = false
	t.Completed = true
	return t
}

// FilterOp enumerates supported filter comparison operators.
type FilterOp string

const (
	OpEq                 FilterOp = "eq"
	OpNeq                FilterOp = "neq"
	OpIn                 FilterOp = "in"
	OpGt                 FilterOp = "gt"
	OpGte                FilterOp = "gte"
	OpLt                 FilterOp = "lt"
	OpLte                FilterOp = "lte"
	OpContains           FilterOp = "contains"
	OpContainsIgnoreCase FilterOp = "containsIgnoreCase"
	OpStartsWith         FilterOp = "startsWith"
	OpIsNull             FilterOp = "isNull"
)

// FilterComparison represents a single predicate on a field or 1:N child path.
type FilterComparison struct {
	Field string
	Op    FilterOp
	Value any
}

// SortCriteria describes one ORDER BY entry.
type SortCriteria struct {
	Field     string
	Direction string // ASC or DESC
}

// SearchRequest captures closed-world search predicates, pagination, and sort rules.
type SearchRequest struct {
	Filters []FilterComparison
	Page    int
	Size    int
	Sort    []SortCriteria
}

// SearchResponse represents a paginated search response.
type SearchResponse struct {
	Items         []Versioned
	Page          int
	Size          int
	TotalElements int64
}

// TotalPages returns the computed total page count.
func (r SearchResponse) TotalPages() int {
	if r.Size <= 0 {
		return 0
	}
	return int((r.TotalElements + int64(r.Size) - 1) / int64(r.Size))
}

// HasNext reports whether another page exists after the current page.
func (r SearchResponse) HasNext() bool {
	return r.Page+1 < r.TotalPages()
}
