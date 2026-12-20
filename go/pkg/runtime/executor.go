package runtime

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/google/uuid"

	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/spec"
)

// FlowResult carries the output aggregate or search page, version, availability maps, and staged events.
type FlowResult struct {
	Value        map[string]any
	SearchPage   *core.SearchResponse
	Version      int64
	AllowedFlows []string
	BlockedFlows map[string]string
	Events       []core.EventEnvelope
}

// Engine coordinates Route/Slice metadata, hooks, storage adapters, outbox/timer stores, and FlowExecutor.
type Engine struct {
	Document       *spec.Document
	Hooks          *HookRegistry
	Clock          Clock
	UnitOfWork     UnitOfWork
	Outbox         OutboxStore
	Inbox          InboxStore
	Timers         TimerStore
	HTTPInvoker    HTTPBindingInvoker
	Persistence    map[string]PersistencePort
	ExpandedFlows  map[string]map[string]*spec.FlowDefinition
	OpIDsByFlowKey map[string]string // "<slice>.<flow>" -> HTTP operationId
}

// NewEngine builds a validated Engine with desugared CRUD/HTTP flows.
func NewEngine(
	doc *spec.Document,
	hooks *HookRegistry,
	clock Clock,
	uow UnitOfWork,
	outbox OutboxStore,
	inbox InboxStore,
	timers TimerStore,
	httpInvoker HTTPBindingInvoker,
	persistence map[string]PersistencePort,
) (*Engine, error) {
	if hooks == nil {
		hooks = NewHookRegistry()
	}
	if clock == nil {
		clock = RealClock{}
	}
	if httpInvoker == nil {
		httpInvoker = UnsupportedHTTPBindingInvoker{}
	}
	if persistence == nil {
		persistence = make(map[string]PersistencePort)
	}
	expanded := make(map[string]map[string]*spec.FlowDefinition, len(doc.Extension.Slices))
	for name, sl := range doc.Extension.Slices {
		expanded[name] = ExpandSliceFlows(sl, doc.Extension.Templates)
	}
	opIDs := make(map[string]string, len(doc.PathOperations))
	for _, op := range doc.PathOperations {
		if op.OperationID != "" {
			opIDs[op.Binding.Flow.String()] = op.OperationID
		}
	}
	return &Engine{
		Document:       doc,
		Hooks:          hooks,
		Clock:          clock,
		UnitOfWork:     uow,
		Outbox:         outbox,
		Inbox:          inbox,
		Timers:         timers,
		HTTPInvoker:    httpInvoker,
		Persistence:    persistence,
		ExpandedFlows:  expanded,
		OpIDsByFlowKey: opIDs,
	}, nil
}

// AllowedHTTPOperationIDs maps flow names to their HTTP operationIds while preserving order.
func (e *Engine) AllowedHTTPOperationIDs(sliceName string, flowNames []string) []string {
	out := make([]string, 0, len(flowNames))
	for _, fn := range flowNames {
		if opID, ok := e.OpIDsByFlowKey[sliceName+"."+fn]; ok {
			out = append(out, opID)
		}
	}
	return out
}

// BlockedHTTPOperationIDs maps blocked flow names to HTTP operationIds and their reasons.
func (e *Engine) BlockedHTTPOperationIDs(sliceName string, blocked map[string]string) map[string]string {
	out := make(map[string]string, len(blocked))
	for fn, reason := range blocked {
		if opID, ok := e.OpIDsByFlowKey[sliceName+"."+fn]; ok {
			out[opID] = reason
		}
	}
	return out
}

// ExecuteFlow executes EVERY HTTP route, CRUD preset, HTTP binding op, async message trigger,
// and state timer through ONE single 5-step path:
// when -> parallel goroutine load -> decide/mutate -> atomic tx commit + timer cancel/arm + outbox -> response.
func (e *Engine) ExecuteFlow(
	ctx context.Context,
	ref spec.FlowRef,
	key string,
	input map[string]any,
	searchReq *core.SearchRequest,
	execCtx core.ExecutionContext,
) (FlowResult, error) {
	sl, ok := e.Document.Extension.Slices[ref.Slice]
	if !ok {
		return FlowResult{}, perrors.NotFoundError("slice", ref.Slice)
	}
	flow, ok := e.ExpandedFlows[ref.Slice][ref.Flow]
	if !ok {
		return FlowResult{}, perrors.NotFoundError("flow", ref.String())
	}
	if _, err := e.requireActorTenantIfSecured(sl, execCtx); err != nil {
		return FlowResult{}, err
	}

	// Remote HTTP binding slice (both resources and RPC ops).
	if sl.HTTP != nil {
		return e.executeHTTPBindingFlow(ctx, sl, flow, key, input, searchReq, execCtx, true)
	}

	// Local search flow.
	if isPureSearchFlow(flow) {
		port, ok := e.Persistence[sl.Name]
		if !ok {
			return FlowResult{}, fmt.Errorf("no persistence adapter wired for slice '%s'", sl.Name)
		}
		req := core.SearchRequest{Page: 0, Size: 20}
		if searchReq != nil {
			req = *searchReq
		}
		req = e.applyTenantFilter(sl, req, execCtx)
		page, err := port.Search(ctx, req)
		if err != nil {
			return FlowResult{}, err
		}
		if execCtx.SecurityEnabled && !execCtx.IsSystem && sliceHasTenant(sl) {
			filtered := make([]core.Versioned, 0, len(page.Items))
			removed := int64(0)
			for _, item := range page.Items {
				if e.enforceTenantAccess(sl, "", item.Value, execCtx) == nil {
					filtered = append(filtered, item)
				} else {
					removed++
				}
			}
			if removed > 0 {
				page.Items = filtered
				if page.TotalElements >= removed {
					page.TotalElements -= removed
				}
			}
		}
		return FlowResult{SearchPage: &page}, nil
	}

	// Local read flow.
	if isPureReadFlow(flow) {
		port, ok := e.Persistence[sl.Name]
		if !ok {
			return FlowResult{}, fmt.Errorf("no persistence adapter wired for slice '%s'", sl.Name)
		}
		loaded, found, err := port.ReadVersioned(ctx, key)
		if err != nil {
			return FlowResult{}, err
		}
		if !found {
			return FlowResult{}, perrors.NotFoundError(sl.Name, key)
		}
		if err := e.enforceTenantAccess(sl, key, loaded.Value, execCtx); err != nil {
			return FlowResult{}, err
		}
		if err := e.runGuards(flow.When.Guards, loaded.Value); err != nil {
			return FlowResult{}, err
		}
		allowed, blocked := e.evaluateFlowAvailability(sl, loaded.Value)
		return FlowResult{
			Value:        loaded.Value,
			Version:      loaded.Version,
			AllowedFlows: allowed,
			BlockedFlows: blocked,
		}, nil
	}

	// Creation flow.
	if flow.IsCreationFlow(sl.State) || (key == "" && flow.EffectiveOutcome().Commit == spec.CommitInsert) {
		return e.executeCreationFlow(ctx, sl, flow, input, execCtx)
	}

	// Existing aggregate mutation / FSM transition / stateless flow.
	return e.executeExistingOrStatelessFlow(ctx, sl, flow, key, input, execCtx)
}

func (e *Engine) executeHTTPBindingFlow(
	ctx context.Context,
	sl *spec.Slice,
	flow *spec.FlowDefinition,
	key string,
	input map[string]any,
	searchReq *core.SearchRequest,
	execCtx core.ExecutionContext,
	required bool,
) (FlowResult, error) {
	op, ok := sl.HTTP.Ops[flow.Name]
	if !ok {
		return FlowResult{}, fmt.Errorf("HTTP binding slice '%s' does not define op '%s'", sl.Name, flow.Name)
	}
	var reqPayload any = input
	if searchReq != nil {
		reqPayload = *searchReq
	} else if op.Request.FromSchema != "" && input != nil {
		reqPayload = MapProjectionBySchema(e.Document, op.Request.FromSchema, input)
	}

	idempKey := ""
	if op.IdempotencyKeyFrom != "" {
		if val := readPath(input, op.IdempotencyKeyFrom); val != nil {
			idempKey = fmt.Sprint(val)
		} else if key != "" {
			idempKey = key
		}
	}

	raw, found, err := e.HTTPInvoker.Invoke(ctx, sl.Name, flow.Name, sl.HTTP, op, key, reqPayload, idempKey, execCtx)
	if err != nil {
		return FlowResult{}, err
	}
	if !found {
		if required {
			id := key
			if id == "" {
				id = flow.Name
			}
			return FlowResult{}, perrors.NotFoundError(sl.Name, id)
		}
		return FlowResult{}, nil
	}
	if page, ok := raw.(core.SearchResponse); ok {
		return FlowResult{SearchPage: &page}, nil
	}
	valMap, _ := raw.(map[string]any)
	if valMap != nil {
		if err := e.runGuards(flow.When.Guards, valMap); err != nil {
			return FlowResult{}, err
		}
	}
	return FlowResult{Value: valMap}, nil
}

func (e *Engine) executeCreationFlow(
	ctx context.Context,
	sl *spec.Slice,
	flow *spec.FlowDefinition,
	input map[string]any,
	execCtx core.ExecutionContext,
) (FlowResult, error) {
	tid, err := e.requireActorTenantIfSecured(sl, execCtx)
	if err != nil {
		return FlowResult{}, err
	}
	defaults := map[string]any{
		sl.Key: uuid.NewString(),
	}
	if sl.State != nil {
		initial := flow.EffectiveOutcome().ToState
		if initial == "" {
			initial = sl.State.Initial
		}
		defaults[sl.State.Field] = initial
	}
	if sliceHasTenant(sl) {
		if tid != "" {
			defaults["tenantId"] = tid
		} else {
			defaults["tenantId"] = "00000000-0000-0000-0000-000000000000"
		}
	}

	aggregate, err := MapWireToDomain(e.Document, sl, e.Hooks, input, defaults)
	if err != nil {
		return FlowResult{}, err
	}

	// Step 1: Parallel goroutine loads.
	loadedSlots, err := e.executeLoadsConcurrently(ctx, sl, aggregate, flow, execCtx)
	if err != nil {
		return FlowResult{}, err
	}

	// Step 2: Guards.
	if err := e.runGuards(flow.When.Guards, aggregate); err != nil {
		return FlowResult{}, err
	}

	// Step 3: Decide / mutate.
	res, err := e.resolveOutcome(flow, aggregate, loadedSlots)
	if err != nil {
		return FlowResult{}, err
	}
	if sl.State != nil && res.targetState != "" {
		res.aggregate[sl.State.Field] = res.targetState
	}

	// Steps 4 & 5: Atomic SQL transaction commit + timer arm + outbox append.
	var flowRes FlowResult
	err = e.runTx(ctx, func(txCtx context.Context) error {
		saved := core.Versioned{Value: res.aggregate, Version: 0}
		if res.commit != spec.CommitNone {
			var commitErr error
			saved, commitErr = e.applyCommit(txCtx, sl, res.commit, res.aggregate, 0)
			if commitErr != nil {
				return commitErr
			}
		}
		aggID := fmt.Sprint(saved.Value[sl.Key])
		if sl.State != nil && res.targetState != "" && e.Timers != nil {
			if armErr := e.armTimersForState(txCtx, sl, aggID, saved.Value, res.targetState); armErr != nil {
				return armErr
			}
		}
		events, emitErr := e.stageEmits(txCtx, saved.Value, res.emits, execCtx)
		if emitErr != nil {
			return emitErr
		}
		allowed, blocked := e.evaluateFlowAvailability(sl, saved.Value)
		flowRes = FlowResult{
			Value:        saved.Value,
			Version:      saved.Version,
			AllowedFlows: allowed,
			BlockedFlows: blocked,
			Events:       events,
		}
		return nil
	})
	return flowRes, err
}

func (e *Engine) executeExistingOrStatelessFlow(
	ctx context.Context,
	sl *spec.Slice,
	flow *spec.FlowDefinition,
	key string,
	input map[string]any,
	execCtx core.ExecutionContext,
) (FlowResult, error) {
	tid, err := e.requireActorTenantIfSecured(sl, execCtx)
	if err != nil {
		return FlowResult{}, err
	}

	var loaded core.Versioned
	hasLoaded := false
	var current map[string]any
	currentState := ""

	if key != "" {
		port, ok := e.Persistence[sl.Name]
		if !ok {
			return FlowResult{}, fmt.Errorf("no persistence adapter wired for slice '%s'", sl.Name)
		}
		var found bool
		var err error
		loaded, found, err = port.ReadVersioned(ctx, key)
		if err != nil {
			return FlowResult{}, err
		}
		if !found {
			return FlowResult{}, perrors.NotFoundError(sl.Name, key)
		}
		if err := e.enforceTenantAccess(sl, key, loaded.Value, execCtx); err != nil {
			return FlowResult{}, err
		}
		if execCtx.IfMatch != nil && *execCtx.IfMatch != loaded.Version {
			return FlowResult{}, perrors.OptimisticLockError(sl.Name, key, *execCtx.IfMatch, loaded.Version)
		}
		hasLoaded = true
		current = cloneMap(loaded.Value)
		if sl.State != nil {
			currentState = fmt.Sprint(current[sl.State.Field])
			if flow.HasStateIn() && !flow.ContainsState(currentState) {
				return FlowResult{}, perrors.InvalidStateError(sl.Name, flow.Name, currentState, flow.When.StateIn)
			}
		}
		if !execCtx.IsSystem && len(input) > 0 {
			current, err = MergeWireIntoDomain(e.Document, sl, e.Hooks, loaded.Value, input)
			if err != nil {
				return FlowResult{}, err
			}
		}
	} else {
		var defaults map[string]any
		if sliceHasTenant(sl) {
			if tid != "" {
				defaults = map[string]any{"tenantId": tid}
			} else {
				defaults = map[string]any{"tenantId": "00000000-0000-0000-0000-000000000000"}
			}
		}
		var err error
		current, err = MapWireToDomain(e.Document, sl, e.Hooks, input, defaults)
		if err != nil {
			return FlowResult{}, err
		}
		if sl.State != nil && current != nil {
			if raw, ok := current[sl.State.Field]; ok && raw != nil {
				currentState = fmt.Sprint(raw)
			}
			if flow.HasStateIn() && !flow.ContainsState(currentState) {
				return FlowResult{}, perrors.InvalidStateError(sl.Name, flow.Name, currentState, flow.When.StateIn)
			}
		}
	}

	// Step 1: Parallel goroutine loads (outside DB tx to avoid holding locks during HTTP I/O).
	loadedSlots, err := e.executeLoadsConcurrently(ctx, sl, current, flow, execCtx)
	if err != nil {
		return FlowResult{}, err
	}

	// Step 2: Guards.
	if err := e.runGuards(flow.When.Guards, current); err != nil {
		return FlowResult{}, err
	}

	// Step 3: Decide / mutate.
	res, err := e.resolveOutcome(flow, current, loadedSlots)
	if err != nil {
		return FlowResult{}, err
	}
	if sl.State != nil && res.targetState != "" && res.aggregate != nil {
		res.aggregate[sl.State.Field] = res.targetState
	}

	expectedVersion := int64(0)
	if hasLoaded {
		expectedVersion = loaded.Version
	}

	// Steps 4 & 5: Atomic SQL tx commit + timer cancel/arm + outbox append.
	var flowRes FlowResult
	err = e.runTx(ctx, func(txCtx context.Context) error {
		saved := core.Versioned{Value: res.aggregate, Version: expectedVersion}
		if res.commit == spec.CommitNone {
			if hasLoaded {
				saved = loaded
			}
		} else {
			var commitErr error
			saved, commitErr = e.applyCommit(txCtx, sl, res.commit, res.aggregate, expectedVersion)
			if commitErr != nil {
				return commitErr
			}
		}
		if sl.State != nil && key != "" && res.targetState != "" && res.targetState != currentState && e.Timers != nil {
			if cancelErr := e.Timers.CancelTimersLeavingState(txCtx, sl.Name, key, res.targetState); cancelErr != nil {
				return cancelErr
			}
			if armErr := e.armTimersForState(txCtx, sl, key, saved.Value, res.targetState); armErr != nil {
				return armErr
			}
		}
		events, emitErr := e.stageEmits(txCtx, saved.Value, res.emits, execCtx)
		if emitErr != nil {
			return emitErr
		}
		allowed, blocked := e.evaluateFlowAvailability(sl, saved.Value)
		flowRes = FlowResult{
			Value:        saved.Value,
			Version:      saved.Version,
			AllowedFlows: allowed,
			BlockedFlows: blocked,
			Events:       events,
		}
		return nil
	})
	return flowRes, err
}

type outcomeResolution struct {
	aggregate   map[string]any
	targetState string
	commit      spec.CommitMode
	emits       []spec.EmitStep
}

func (e *Engine) resolveOutcome(
	flow *spec.FlowDefinition,
	current map[string]any,
	loadedSlots map[string]map[string]any,
) (outcomeResolution, error) {
	next := cloneMap(current)
	if flow.IsDecisionFlow() {
		decider, ok := e.Hooks.Decider(flow.Decide)
		if !ok {
			return outcomeResolution{}, fmt.Errorf("decider hook '%s' is not registered", flow.Decide)
		}
		outcomeKey, err := decider(next, loadedSlots)
		if err != nil {
			return outcomeResolution{}, err
		}
		branch, ok := flow.On[outcomeKey]
		if !ok {
			return outcomeResolution{}, fmt.Errorf("decider '%s' returned undeclared outcome '%s'", flow.Decide, outcomeKey)
		}
		if branch.Mutator != "" {
			mut, ok := e.Hooks.Mutator(branch.Mutator)
			if !ok {
				return outcomeResolution{}, fmt.Errorf("mutator hook '%s' is not registered", branch.Mutator)
			}
			next, err = mut(next)
			if err != nil {
				return outcomeResolution{}, err
			}
		}
		return outcomeResolution{
			aggregate:   next,
			targetState: branch.ToState,
			commit:      branch.Commit,
			emits:       branch.Emit,
		}, nil
	}

	oc := flow.EffectiveOutcome()
	if oc.Mutator != "" {
		mut, ok := e.Hooks.Mutator(oc.Mutator)
		if !ok {
			return outcomeResolution{}, fmt.Errorf("mutator hook '%s' is not registered", oc.Mutator)
		}
		var err error
		next, err = mut(next)
		if err != nil {
			return outcomeResolution{}, err
		}
	}
	return outcomeResolution{
		aggregate:   next,
		targetState: oc.ToState,
		commit:      oc.Commit,
		emits:       oc.Emit,
	}, nil
}

func (e *Engine) executeLoadsConcurrently(
	ctx context.Context,
	sourceSlice *spec.Slice,
	aggregate map[string]any,
	flow *spec.FlowDefinition,
	execCtx core.ExecutionContext,
) (map[string]map[string]any, error) {
	if len(flow.Load) == 0 {
		return map[string]map[string]any{}, nil
	}
	if len(flow.Load) == 1 {
		for _, step := range flow.Load {
			val, err := e.executeSingleLoad(ctx, sourceSlice, aggregate, step, execCtx)
			if err != nil {
				return nil, err
			}
			return map[string]map[string]any{step.Slot: val}, nil
		}
	}

	results := make(map[string]map[string]any, len(flow.Load))
	var mu sync.Mutex
	var wg sync.WaitGroup
	var firstErr error
	var errOnce sync.Once

	loadCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	for _, slot := range flow.LoadOrder {
		step := flow.Load[slot]
		wg.Add(1)
		go func(st spec.LoadStep) {
			defer wg.Done()
			val, err := e.executeSingleLoad(loadCtx, sourceSlice, aggregate, st, execCtx)
			if err != nil {
				errOnce.Do(func() {
					firstErr = err
					cancel()
				})
				return
			}
			mu.Lock()
			results[st.Slot] = val
			mu.Unlock()
		}(step)
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	return results, nil
}

func (e *Engine) executeSingleLoad(
	ctx context.Context,
	sourceSlice *spec.Slice,
	aggregate map[string]any,
	step spec.LoadStep,
	execCtx core.ExecutionContext,
) (map[string]any, error) {
	targetSlice, ok := e.Document.Extension.Slices[step.Call.Slice]
	if !ok {
		return nil, perrors.NotFoundError("slice", step.Call.Slice)
	}
	targetFlow, ok := e.ExpandedFlows[targetSlice.Name][step.Call.Flow]
	if !ok {
		return nil, perrors.NotFoundError("flow", step.Call.String())
	}

	keyForCall := ""
	inputObj := aggregate
	if step.InputFrom != "" && step.InputFrom != sourceSlice.Name {
		rel := strings.TrimPrefix(step.InputFrom, sourceSlice.Name+".")
		rawVal := readPath(aggregate, rel)
		if m, ok := rawVal.(map[string]any); ok {
			inputObj = m
		} else if rawVal != nil {
			keyForCall = fmt.Sprint(rawVal)
			inputObj = nil
		}
	}

	if targetSlice.HTTP != nil {
		res, err := e.executeHTTPBindingFlow(ctx, targetSlice, targetFlow, keyForCall, inputObj, nil, execCtx, step.Required)
		if err != nil {
			return nil, err
		}
		return res.Value, nil
	}

	port, ok := e.Persistence[targetSlice.Name]
	if !ok {
		return nil, fmt.Errorf("no persistence adapter wired for slice '%s'", targetSlice.Name)
	}
	if keyForCall == "" && inputObj != nil {
		if v := inputObj[targetSlice.Key]; v != nil {
			keyForCall = fmt.Sprint(v)
		}
	}
	loaded, found, err := port.ReadVersioned(ctx, keyForCall)
	if err != nil {
		return nil, err
	}
	if !found {
		if step.Required {
			return nil, perrors.NotFoundError(targetSlice.Name, keyForCall)
		}
		return nil, nil
	}
	if !execCtx.IsSystem {
		if err := e.enforceTenantAccess(targetSlice, keyForCall, loaded.Value, execCtx); err != nil {
			if !step.Required && perrors.IsErrorCode(err, "RESOURCE_NOT_FOUND") {
				return nil, nil
			}
			return nil, err
		}
	}
	return loaded.Value, nil
}

func (e *Engine) applyCommit(
	ctx context.Context,
	sl *spec.Slice,
	mode spec.CommitMode,
	aggregate map[string]any,
	expectedVersion int64,
) (core.Versioned, error) {
	port, ok := e.Persistence[sl.Name]
	if !ok {
		return core.Versioned{}, fmt.Errorf("no persistence adapter wired for slice '%s'", sl.Name)
	}
	switch mode {
	case spec.CommitInsert:
		return port.Insert(ctx, aggregate)
	case spec.CommitUpdate:
		return port.UpdateVersioned(ctx, aggregate, expectedVersion)
	case spec.CommitUpsert:
		return port.Upsert(ctx, aggregate)
	case spec.CommitDelete:
		id := fmt.Sprint(aggregate[sl.Key])
		if err := port.Delete(ctx, id); err != nil {
			return core.Versioned{}, err
		}
		return core.Versioned{Value: aggregate, Version: expectedVersion + 1}, nil
	default:
		return core.Versioned{Value: aggregate, Version: expectedVersion}, nil
	}
}

func (e *Engine) armTimersForState(
	ctx context.Context,
	sl *spec.Slice,
	aggregateID string,
	aggregate map[string]any,
	state string,
) error {
	now := e.Clock.Now()
	for _, tim := range e.Document.Extension.Triggers.Timers {
		if tim.Target.Flow.Slice != sl.Name {
			continue
		}
		inMatch := false
		for _, s := range tim.InStates {
			if s == state {
				inMatch = true
				break
			}
		}
		if !inMatch {
			continue
		}
		dueAt := now
		if tim.HasAfter {
			dueAt = now.Add(tim.After)
		} else if tim.AtField != "" {
			return fmt.Errorf("timer '%s' atField not supported in this runtime build", tim.ID)
		}
		sched := core.ScheduledTimer{
			TimerID:     uuid.NewString(),
			SliceName:   sl.Name,
			AggregateID: aggregateID,
			TimerName:   tim.ID,
			FlowName:    tim.Target.Flow.Flow,
			InStates:    append([]string(nil), tim.InStates...),
			DueAt:       dueAt,
		}
		if tim.Repeat != nil {
			sched.HasRepeat = true
			sched.RepeatEvery = tim.Repeat.Every
			sched.MaxOccurrences = tim.Repeat.MaxOccurrences
		}
		if err := e.Timers.Arm(ctx, sched); err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) stageEmits(
	ctx context.Context,
	aggregate map[string]any,
	emits []spec.EmitStep,
	execCtx core.ExecutionContext,
) ([]core.EventEnvelope, error) {
	if len(emits) == 0 || e.Outbox == nil {
		return nil, nil
	}
	now := e.Clock.Now()
	out := make([]core.EventEnvelope, 0, len(emits))
	for _, emit := range emits {
		payload := aggregate
		if emit.Projection.FromSchema != "" && aggregate != nil {
			payload = MapProjectionBySchema(e.Document, emit.Projection.FromSchema, aggregate)
		}
		ordKey := ""
		if emit.OrderingKeyFrom != "" && aggregate != nil {
			if v := readPath(aggregate, emit.OrderingKeyFrom); v != nil {
				ordKey = fmt.Sprint(v)
			}
		}
		env := core.EventEnvelope{
			EventID:       uuid.NewString(),
			EventType:     emit.EventType,
			Channel:       emit.Channel,
			OrderingKey:   ordKey,
			CorrelationID: execCtx.CorrelationID,
			Traceparent:   execCtx.Traceparent,
			OccurredAt:    now,
			Payload:       payload,
		}
		if err := e.Outbox.Append(ctx, env); err != nil {
			return nil, err
		}
		out = append(out, env)
	}
	return out, nil
}

func (e *Engine) runGuards(guardIDs []string, aggregate map[string]any) error {
	for _, gID := range guardIDs {
		fn, ok := e.Hooks.Guard(gID)
		if !ok {
			return fmt.Errorf("guard hook '%s' is not registered", gID)
		}
		if err := fn(aggregate); err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) evaluateFlowAvailability(sl *spec.Slice, aggregate map[string]any) ([]string, map[string]string) {
	if sl.State == nil || aggregate == nil {
		return []string{}, map[string]string{}
	}
	rawState, ok := aggregate[sl.State.Field]
	if !ok || rawState == nil {
		return []string{}, map[string]string{}
	}
	currentState := fmt.Sprint(rawState)
	isTerminal := sl.State.IsTerminal(currentState)

	allowed := make([]string, 0)
	blocked := make(map[string]string)

	// Deterministic iteration order: explicit FlowOrder first, then any extra expanded flows.
	seen := make(map[string]bool)
	ordered := make([]string, 0, len(sl.FlowOrder))
	for _, fn := range sl.FlowOrder {
		ordered = append(ordered, fn)
		seen[fn] = true
	}
	for fn := range e.ExpandedFlows[sl.Name] {
		if !seen[fn] {
			ordered = append(ordered, fn)
		}
	}

	for _, fn := range ordered {
		candidate := e.ExpandedFlows[sl.Name][fn]
		if !candidate.HasStateIn() {
			continue
		}
		if candidate.ContainsState(currentState) {
			guardErr := e.evaluateGuardsNonFatal(candidate.When.Guards, aggregate)
			if guardErr == "" {
				allowed = append(allowed, candidate.Name)
			} else {
				reason := candidate.When.BlockedReason
				if reason == "" {
					reason = guardErr
				}
				blocked[candidate.Name] = reason
			}
		} else if !isTerminal && candidate.When.BlockedReason != "" {
			blocked[candidate.Name] = candidate.When.BlockedReason
		}
	}
	return allowed, blocked
}

func (e *Engine) evaluateGuardsNonFatal(guardIDs []string, aggregate map[string]any) string {
	for _, gID := range guardIDs {
		fn, ok := e.Hooks.Guard(gID)
		if !ok {
			continue
		}
		if err := fn(aggregate); err != nil {
			if err.Error() != "" {
				return err.Error()
			}
			return fmt.Sprintf("Blocked by guard '%s'", gID)
		}
	}
	return ""
}

func sliceHasTenant(sl *spec.Slice) bool {
	if sl == nil {
		return false
	}
	_, ok := sl.Model.AddFields["tenantId"]
	return ok
}

func actorTenantID(execCtx core.ExecutionContext) string {
	if execCtx.Actor == nil {
		return ""
	}
	tid, _ := execCtx.Actor["tenantId"].(string)
	return strings.TrimSpace(tid)
}

func (e *Engine) requireActorTenantIfSecured(sl *spec.Slice, execCtx core.ExecutionContext) (string, error) {
	if !sliceHasTenant(sl) {
		return "", nil
	}
	tid := actorTenantID(execCtx)
	if execCtx.SecurityEnabled && !execCtx.IsSystem && tid == "" {
		return "", perrors.TenantClaimRequiredError(
			fmt.Sprintf("Authenticated actor must carry a non-empty 'tenantId' claim to access slice '%s'", sl.Name))
	}
	return tid, nil
}

func (e *Engine) applyTenantFilter(sl *spec.Slice, req core.SearchRequest, execCtx core.ExecutionContext) core.SearchRequest {
	if !sliceHasTenant(sl) {
		return req
	}
	tid := actorTenantID(execCtx)
	if tid == "" {
		return req
	}
	req.Filters = append(req.Filters, core.FilterComparison{
		Field: "tenantId",
		Op:    core.OpEq,
		Value: tid,
	})
	return req
}

func (e *Engine) enforceTenantAccess(sl *spec.Slice, id string, entity map[string]any, execCtx core.ExecutionContext) error {
	if !sliceHasTenant(sl) || execCtx.IsSystem {
		return nil
	}
	actorTenant, err := e.requireActorTenantIfSecured(sl, execCtx)
	if err != nil {
		return err
	}
	entityTenant := ""
	if entity != nil {
		if raw, ok := entity["tenantId"].(string); ok {
			entityTenant = strings.TrimSpace(raw)
		}
	}
	if execCtx.SecurityEnabled {
		if entity == nil || entityTenant == "" || !strings.EqualFold(actorTenant, entityTenant) {
			return perrors.NotFoundError(sl.Name, id)
		}
		return nil
	}
	if actorTenant != "" && entityTenant != "" && !strings.EqualFold(actorTenant, entityTenant) {
		return perrors.NotFoundError(sl.Name, id)
	}
	return nil
}

func (e *Engine) runTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	if e.UnitOfWork == nil {
		return fn(ctx)
	}
	return e.UnitOfWork.RunInTx(ctx, fn)
}

func isPureSearchFlow(flow *spec.FlowDefinition) bool {
	return flow.Name == "search" &&
		!flow.IsDecisionFlow() &&
		!flow.HasStateIn() &&
		flow.EffectiveOutcome().Commit == spec.CommitNone &&
		flow.EffectiveOutcome().Mutator == "" &&
		flow.EffectiveOutcome().ToState == ""
}

func isPureReadFlow(flow *spec.FlowDefinition) bool {
	return flow.Name == "read" &&
		!flow.IsDecisionFlow() &&
		!flow.HasStateIn() &&
		len(flow.Load) == 0 &&
		flow.EffectiveOutcome().Commit == spec.CommitNone &&
		flow.EffectiveOutcome().Mutator == "" &&
		flow.EffectiveOutcome().ToState == ""
}
