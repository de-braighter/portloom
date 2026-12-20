package uiclient

import (
	"context"
	"fmt"
	"net/url"
	"slices"
	"strings"
)

// ActorSession holds the authenticated principal and bearer token.
type ActorSession struct {
	Token       string
	UserID      string
	TenantID    string
	Email       string
	DisplayName string
	Roles       []string
	Scopes      []string
}

// HasScope reports whether the session grants the given scope.
func (s *ActorSession) HasScope(scope string) bool {
	if s == nil {
		return false
	}
	return slices.Contains(s.Scopes, scope)
}

// ToastMessage represents a transient user notification emitted by Reactions.
type ToastMessage struct {
	Key  string
	Tone string
	Text string
}

// RouteMatchResult identifies a matched page and extracted :param values.
type RouteMatchResult struct {
	PageKey string
	Page    PageDefinition
	Params  map[string]string
}

// ConfirmFunc prompts the user before executing a confirmKey-guarded action.
type ConfirmFunc func(operationID, message string) bool

// AppRuntime is the framework-neutral Portloom UI state machine, router, Reaction runner,
// and data loader consumed by the native Win32 frontend and the native Win32 E2E runner.
type AppRuntime struct {
	Bundle     *ContractBundle
	Transport  Transport
	Translator *Translator

	Session        *ActorSession
	CurrentRoute   string
	CurrentPageKey string
	CurrentParams  map[string]string
	ReturnURL      string
	PageState      string
	OpenDialog     string
	PageData       map[string]any
	ViewData       map[string]any
	CustomerLookup map[string]string
	ActiveFilters  map[string]any
	Toast          *ToastMessage
	ErrorBanner    string
	FieldErrors    map[string][]string
	AccessDenied   bool
	LastStatus     int

	ConfirmHandler ConfirmFunc
	Listeners      []func()
}

// NewAppRuntime creates a runtime positioned at Bundle.UI.DefaultRoute (or caller-navigated route).
func NewAppRuntime(bundle *ContractBundle, transport Transport, locale string) *AppRuntime {
	return &AppRuntime{
		Bundle:         bundle,
		Transport:      transport,
		Translator:     NewTranslator(locale),
		CurrentParams:  map[string]string{},
		PageData:       map[string]any{},
		ViewData:       map[string]any{},
		CustomerLookup: map[string]string{},
		ActiveFilters:  map[string]any{},
		FieldErrors:    map[string][]string{},
	}
}

// OnChange registers a UI refresh listener.
func (r *AppRuntime) OnChange(fn func()) {
	r.Listeners = append(r.Listeners, fn)
}

func (r *AppRuntime) notify() {
	for _, fn := range r.Listeners {
		fn()
	}
}

// SetSession sets or clears the active session explicitly (used by E2E actor switching and login).
func (r *AppRuntime) SetSession(s *ActorSession) {
	r.Session = s
	r.AccessDenied = false
}

// ClearSession signs out and navigates to the unauthenticated route.
func (r *AppRuntime) ClearSession() {
	r.Session = nil
	r.ReturnURL = ""
	r.Navigate(r.Bundle.UI.UnauthenticatedRoute)
}

// CurrentPage returns the active PageDefinition.
func (r *AppRuntime) CurrentPage() (PageDefinition, bool) {
	p, ok := r.Bundle.Pages[r.CurrentPageKey]
	return p, ok
}

// Scope builds the DataScope for the current page.
func (r *AppRuntime) Scope(self any) DataScope {
	ctxMap := map[string]any{}
	if r.Session != nil {
		ctxMap["userId"] = r.Session.UserID
		ctxMap["tenantId"] = r.Session.TenantID
		ctxMap["displayName"] = r.Session.DisplayName
		ctxMap["scopes"] = r.Session.Scopes
		ctxMap["roles"] = r.Session.Roles
	}
	return DataScope{
		Self:    self,
		Params:  r.CurrentParams,
		Context: ctxMap,
		Data:    r.PageData,
	}
}

// VisibleNavigation filters top-level navigation items by requiredScope against the active session.
func (r *AppRuntime) VisibleNavigation() []NavigationItem {
	var out []NavigationItem
	for _, item := range r.Bundle.UI.Navigation {
		if item.RequiredScope == "" || (r.Session != nil && r.Session.HasScope(item.RequiredScope)) {
			out = append(out, item)
		}
	}
	return out
}

// MatchRoute matches a path (without query string) against all free and desugared pages.
func (r *AppRuntime) MatchRoute(path string) (RouteMatchResult, bool) {
	clean := path
	if idx := strings.Index(clean, "?"); idx >= 0 {
		clean = clean[:idx]
	}
	if clean == "" {
		clean = "/"
	}
	if clean != "/" {
		clean = strings.TrimRight(clean, "/")
	}
	// Exact matches first, then parameterized routes.
	for _, key := range r.Bundle.PageOrder {
		p := r.Bundle.Pages[key]
		if !strings.Contains(p.Route, ":") && p.Route == clean {
			return RouteMatchResult{PageKey: key, Page: p, Params: map[string]string{}}, true
		}
	}
	for _, key := range r.Bundle.PageOrder {
		p := r.Bundle.Pages[key]
		if params, ok := matchRoutePattern(p.Route, clean); ok {
			return RouteMatchResult{PageKey: key, Page: p, Params: params}, true
		}
	}
	return RouteMatchResult{}, false
}

func matchRoutePattern(pattern, path string) (map[string]string, bool) {
	patParts := strings.Split(strings.Trim(pattern, "/"), "/")
	pathParts := strings.Split(strings.Trim(path, "/"), "/")
	if len(patParts) != len(pathParts) {
		return nil, false
	}
	params := map[string]string{}
	for i := range patParts {
		if strings.HasPrefix(patParts[i], ":") {
			name := strings.TrimPrefix(patParts[i], ":")
			params[name] = pathParts[i]
			continue
		}
		if patParts[i] != pathParts[i] {
			return nil, false
		}
	}
	return params, true
}

// SanitizeReturnURL allows only same-origin single-leading-slash relative paths.
func SanitizeReturnURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") || strings.ContainsAny(raw, "\\\r\n") {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "" || u.Host != "" {
		return ""
	}
	return u.RequestURI()
}

// Navigate resolves route guards, updates page state, executes page loads, and notifies listeners.
func (r *AppRuntime) Navigate(rawURL string) error {
	r.ErrorBanner = ""
	r.FieldErrors = map[string][]string{}
	r.OpenDialog = ""
	r.AccessDenied = false
	r.ActiveFilters = map[string]any{}

	parsed, err := url.Parse(rawURL)
	if err != nil {
		parsed = &url.URL{Path: r.Bundle.UI.DefaultRoute}
	}
	path := parsed.Path
	if path == "" || path == "/" {
		path = r.Bundle.UI.DefaultRoute
	}
	if qRet := SanitizeReturnURL(parsed.Query().Get("returnUrl")); qRet != "" {
		r.ReturnURL = qRet
	}

	match, ok := r.MatchRoute(path)
	if !ok {
		r.ErrorBanner = "Route not found: " + path
		r.CurrentRoute = path
		r.notify()
		return fmt.Errorf("route not found: %s", path)
	}

	switch match.Page.EffectiveAccess() {
	case "authenticated":
		if r.Session == nil {
			safeReturn := SanitizeReturnURL(parsed.RequestURI())
			if safeReturn == "" {
				safeReturn = SanitizeReturnURL(path)
			}
			r.ReturnURL = safeReturn
			target := r.Bundle.UI.UnauthenticatedRoute
			if safeReturn != "" {
				target += "?returnUrl=" + url.QueryEscape(safeReturn)
			}
			return r.Navigate(target)
		}
		for _, sc := range match.Page.RequiredScopes {
			if !r.Session.HasScope(sc) {
				r.CurrentRoute = path
				r.CurrentPageKey = match.PageKey
				r.CurrentParams = match.Params
				r.PageState = ""
				r.PageData = map[string]any{}
				r.ViewData = map[string]any{}
				r.AccessDenied = true
				r.ErrorBanner = "Missing required scope: " + sc
				r.notify()
				return nil
			}
		}
	case "anonymous-only":
		if r.Session != nil {
			return r.Navigate(r.Bundle.UI.DefaultRoute)
		}
	}

	r.CurrentRoute = path
	r.CurrentPageKey = match.PageKey
	r.CurrentParams = match.Params
	r.PageData = map[string]any{}
	r.ViewData = map[string]any{}
	if match.Page.States != nil {
		r.PageState = match.Page.States.Initial
	} else {
		r.PageState = ""
	}

	loadErr := r.RefreshData()
	r.notify()
	return loadErr
}

// RefreshData re-runs page loads, view operation blocks, and customer lookup cache.
func (r *AppRuntime) RefreshData() error {
	page, ok := r.CurrentPage()
	if !ok || r.AccessDenied {
		return nil
	}
	var firstErr error
	token := ""
	if r.Session != nil {
		token = r.Session.Token
	}

	// Execute declarative page.load entries.
	for _, key := range sortedKeys(page.Load) {
		spec := page.Load[key]
		pathParams := r.resolveParams(spec.Params, nil)
		body := map[string]any{}
		if len(r.ActiveFilters) > 0 && strings.HasPrefix(spec.OperationID, "search") {
			for fk, fv := range r.ActiveFilters {
				body[fk] = fv
			}
		}
		resp, err := r.Transport.Invoke(context.Background(), TransportRequest{
			OperationID: spec.OperationID,
			PathParams:  pathParams,
			Body:        body,
			Token:       token,
		})
		if err != nil {
			if spec.IsRequired() && firstErr == nil {
				firstErr = err
				r.ErrorBanner = err.Error()
			}
			continue
		}
		r.LastStatus = resp.Status
		r.PageData[key] = resp.Data
	}

	// Populate lookup labels for CustomerDto if session has customers:read.
	if r.Session != nil && r.Session.HasScope("customers:read") {
		if resp, err := r.Transport.Invoke(context.Background(), TransportRequest{
			OperationID: "searchCustomers",
			Body:        map[string]any{},
			Token:       token,
		}); err == nil {
			r.indexCustomerLookups(resp.Data)
		}
	}

	// Execute view blocks with independent operationId (e.g. related tables or composer leftRail list).
	for i, blk := range page.Blocks {
		if blk.Kind != "view" || blk.OperationID == "" {
			continue
		}
		body := map[string]any{}
		if blk.FixedFilter != nil {
			self := r.PageData["item"]
			scope := r.Scope(self)
			for fk, expr := range blk.FixedFilter {
				if val, ok := ResolveDataPath(expr, scope); ok {
					body[fk] = val
				}
			}
		}
		if len(r.ActiveFilters) > 0 && len(blk.QuickFilters) > 0 {
			for fk, fv := range r.ActiveFilters {
				body[fk] = fv
			}
		}
		resp, err := r.Transport.Invoke(context.Background(), TransportRequest{
			OperationID: blk.OperationID,
			Body:        body,
			Token:       token,
		})
		if err == nil {
			r.ViewData[fmt.Sprintf("block_%d", i)] = resp.Data
			if blk.Schema == "CustomerDto" {
				r.indexCustomerLookups(resp.Data)
			}
		}
	}
	return firstErr
}

// SetQuickFilter applies a quick filter and refreshes page data.
func (r *AppRuntime) SetQuickFilter(field string, value any) error {
	if value == nil || strings.TrimSpace(fmt.Sprint(value)) == "" {
		delete(r.ActiveFilters, field)
	} else {
		r.ActiveFilters[field] = value
	}
	err := r.RefreshData()
	r.notify()
	return err
}

// CustomerLabel resolves a customerId UUID via CustomerDto.labelTemplate.
func (r *AppRuntime) CustomerLabel(customerID string) string {
	if lbl, ok := r.CustomerLookup[customerID]; ok && lbl != "" {
		return lbl
	}
	return customerID
}

// BlockVisible evaluates inStates and visibleWhen rules for a block.
func (r *AppRuntime) BlockVisible(blk Block) bool {
	if len(blk.InStates) > 0 && !slices.Contains(blk.InStates, r.PageState) {
		return false
	}
	if blk.VisibleWhen != nil {
		return EvalCondition(blk.VisibleWhen, r.Scope(r.PageData["item"]))
	}
	return true
}

// ExecuteAction runs an 'act' operation (validating request body, invoking transport, running Reactions).
func (r *AppRuntime) ExecuteAction(opID string, pathParams map[string]string, body map[string]any, onSuccess *Reaction, confirmKey string) (bool, error) {
	r.ErrorBanner = ""
	r.FieldErrors = map[string][]string{}
	r.Toast = nil

	if confirmKey != "" && r.ConfirmHandler != nil {
		msg := r.Translator.T(confirmKey)
		if !r.ConfirmHandler(opID, msg) {
			r.notify()
			return false, nil
		}
	}

	// Client-side OpenAPI schema validation when requestBody is declared.
	if spec, ok := r.Bundle.Operations[opID]; ok && spec.RequestSchema != nil && spec.RequestReq {
		if errs := ValidateObject(r.Bundle, spec.RequestSchema, body); len(errs) > 0 {
			r.FieldErrors = errs
			r.ErrorBanner = "Please correct the highlighted fields."
			r.notify()
			return false, NewProblemDetail(400, "Validation Failed", r.ErrorBanner, "VALIDATION_FAILED", errs)
		}
	}

	token := ""
	if r.Session != nil {
		token = r.Session.Token
	}
	resolvedParams := pathParams
	if len(resolvedParams) == 0 {
		resolvedParams = r.CurrentParams
	}
	resp, err := r.Transport.Invoke(context.Background(), TransportRequest{
		OperationID: opID,
		PathParams:  resolvedParams,
		Body:        body,
		Token:       token,
	})
	if err != nil {
		if prob, isProb := err.(*ProblemDetail); isProb {
			r.FieldErrors = MapProblemFieldErrors(prob)
			r.ErrorBanner = prob.Error()
		} else {
			r.ErrorBanner = err.Error()
		}
		r.notify()
		return false, err
	}
	r.LastStatus = resp.Status

	// If this was a flow-bar transition returning an updated entity, update PageData.
	if m, isMap := resp.Data.(map[string]any); isMap {
		if _, hasAllowed := m["_allowedFlows"]; hasAllowed {
			if _, hasItem := r.PageData["item"]; hasItem {
				r.PageData["item"] = m
			}
			if _, hasActive := r.PageData["activeChange"]; hasActive {
				r.PageData["activeChange"] = m
			}
		}
	}

	if err := r.ApplyReaction(onSuccess, resp.Data); err != nil {
		r.notify()
		return true, err
	}
	r.notify()
	return true, nil
}

// ExecuteCustomAction runs a named action declared in a custom block's `actions:` map.
func (r *AppRuntime) ExecuteCustomAction(blk Block, actionKey string, payload map[string]any) (bool, error) {
	act, ok := blk.Actions[actionKey]
	if !ok {
		return false, fmt.Errorf("unknown custom action %q on hook %q", actionKey, blk.CustomHook)
	}
	return r.ExecuteAction(act.OperationID, r.CurrentParams, payload, act.OnSuccess, act.ConfirmKey)
}

// ApplyReaction executes a Portloom Reaction (switchOn, effect, setState, openDialog, toastKey, navigate).
func (r *AppRuntime) ApplyReaction(rx *Reaction, payload any) error {
	if rx == nil {
		return nil
	}
	if rx.SwitchOn != "" {
		scope := r.Scope(payload)
		val, ok := ResolveDataPath(rx.SwitchOn, scope)
		if ok {
			key := FormatScalar(val)
			if branch, found := rx.Cases[key]; found {
				return r.ApplyReaction(&branch, payload)
			}
		}
		return nil
	}

	if rx.Effect == "establish-session" {
		if m, ok := payload.(map[string]any); ok {
			actorMap, _ := m["actor"].(map[string]any)
			r.Session = &ActorSession{
				Token:       fmt.Sprint(m["token"]),
				UserID:      fmt.Sprint(actorMap["userId"]),
				TenantID:    fmt.Sprint(actorMap["tenantId"]),
				Email:       fmt.Sprint(actorMap["email"]),
				DisplayName: fmt.Sprint(actorMap["displayName"]),
				Roles:       StringSlice(actorMap["roles"]),
				Scopes:      StringSlice(actorMap["scopes"]),
			}
		}
	}
	if rx.Effect == "clear-session" {
		r.Session = nil
	}
	if rx.Effect == "close-dialog" {
		r.OpenDialog = ""
	}
	if rx.SetState != "" {
		r.PageState = rx.SetState
	}
	if rx.OpenDialog != "" {
		r.OpenDialog = rx.OpenDialog
	}
	if rx.ToastKey != "" {
		tone := rx.ToastTone
		if tone == "" {
			tone = "success"
		}
		r.Toast = &ToastMessage{
			Key:  rx.ToastKey,
			Tone: tone,
			Text: r.Translator.T(rx.ToastKey),
		}
	}
	if rx.Effect == "refresh-data" {
		if err := r.RefreshData(); err != nil {
			return err
		}
	}
	if rx.Navigate != nil {
		if rx.Navigate.ToReturnUrlOr != "" {
			target := SanitizeReturnURL(r.ReturnURL)
			if target == "" {
				target = rx.Navigate.ToReturnUrlOr
			}
			r.ReturnURL = ""
			return r.Navigate(target)
		}
		if rx.Navigate.To != "" {
			target := rx.Navigate.To
			scope := r.Scope(payload)
			for pKey, expr := range rx.Navigate.Params {
				if val, ok := ResolveDataPath(expr, scope); ok {
					target = strings.ReplaceAll(target, ":"+pKey, url.PathEscape(FormatScalar(val)))
				}
			}
			return r.Navigate(target)
		}
	}
	return nil
}

// ActiveFlows extracts _allowedFlows and _blockedFlows for a flow-bar block.
func (r *AppRuntime) ActiveFlows(blk Block) (allowed []string, blocked map[string]string) {
	blocked = map[string]string{}
	if blk.AllowedFlowsFrom == "" {
		return nil, blocked
	}
	scope := r.Scope(r.PageData["item"])
	if val, ok := ResolveDataPath(blk.AllowedFlowsFrom, scope); ok {
		allowed = StringSlice(val)
	}
	parent := strings.TrimSuffix(blk.AllowedFlowsFrom, "._allowedFlows")
	if bVal, ok := ResolveDataPath(parent+"._blockedFlows", scope); ok {
		blocked = StringMap(bVal)
	}
	return allowed, blocked
}

// TriggerShortcut executes the currently enabled flow or action bound to a normalized shortcut chord (e.g. "Ctrl+J").
func (r *AppRuntime) TriggerShortcut(chord string) (bool, string, error) {
	page, ok := r.CurrentPage()
	if !ok || r.AccessDenied {
		return false, "", nil
	}
	norm := normalizeShortcut(chord)
	for _, blk := range page.Blocks {
		if !r.BlockVisible(blk) || blk.Kind != "act" {
			continue
		}
		if blk.Variant == "flow-bar" {
			allowed, _ := r.ActiveFlows(blk)
			for opID, ux := range blk.FlowUx {
				if ux.Shortcut != "" && normalizeShortcut(ux.Shortcut) == norm && slices.Contains(allowed, opID) {
					ok, err := r.ExecuteAction(opID, r.CurrentParams, nil, blk.OnSuccess, ux.ConfirmKey)
					return ok, opID, err
				}
			}
		} else if blk.Shortcut != "" && normalizeShortcut(blk.Shortcut) == norm {
			ok, err := r.ExecuteAction(blk.OperationID, r.CurrentParams, nil, blk.OnSuccess, blk.ConfirmKey)
			return ok, blk.OperationID, err
		}
	}
	return false, "", nil
}

func normalizeShortcut(s string) string {
	s = strings.ToUpper(strings.TrimSpace(s))
	s = strings.ReplaceAll(s, "MOD+", "CTRL+")
	return s
}

func (r *AppRuntime) resolveParams(exprs map[string]string, self any) map[string]string {
	out := map[string]string{}
	scope := r.Scope(self)
	for k, expr := range exprs {
		if val, ok := ResolveDataPath(expr, scope); ok {
			out[k] = FormatScalar(val)
		}
	}
	return out
}

func (r *AppRuntime) indexCustomerLookups(raw any) {
	items := ExtractItems(raw)
	tmpl := ""
	if s, ok := r.Bundle.UI.Schemas["CustomerDto"]; ok {
		tmpl = s.LabelTemplate
	}
	for _, item := range items {
		id := FormatScalar(item["id"])
		if id == "" {
			continue
		}
		label := InterpolateTemplate(tmpl, DataScope{Self: item})
		if label == "" {
			label = FormatScalar(item["name"])
		}
		r.CustomerLookup[id] = label
	}
}

// ExtractItems returns a slice of row maps from either a paged DTO ({items: [...]}) or a raw array.
func ExtractItems(raw any) []map[string]any {
	var list []any
	switch v := raw.(type) {
	case map[string]any:
		if items, ok := v["items"].([]any); ok {
			list = items
		}
	case []any:
		list = v
	}
	out := make([]map[string]any, 0, len(list))
	for _, el := range list {
		if m, ok := el.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}
