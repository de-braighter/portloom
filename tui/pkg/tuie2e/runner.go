package tuie2e

import (
	"fmt"
	"slices"
	"strings"

	"portloom.dev/portloom-tui/pkg/tuikit"
	"portloom.dev/portloom-tui/pkg/uiclient"
)

// SuiteReport summarizes all 6 terminal ScreenBuffer UI-E2E verification gates.
type SuiteReport struct {
	WitnessCoverageOK int
	RoutesVerified    int
	WidgetsInspected  int
	I18nChecks        int
	OverlapChecks     int
	HookStepsPassed   int
	JourneySteps      int
	ComposerSteps     int
}

// Runner drives TUIApp via real KeyEvent sequences against the local HTTP ContractSimulator.
type Runner struct {
	spec   *E2ESpec
	bundle *uiclient.ContractBundle
	sim    *ContractSimulator
	app    *tuikit.TUIApp
	rt     *uiclient.AppRuntime
}

// NewRunner wires E2ESpec, ContractSimulator, HttpTransport, AppRuntime, and TUIApp (default 120x40).
func NewRunner(e2ePath string) (*Runner, error) {
	spec, err := LoadE2ESpec(e2ePath)
	if err != nil {
		return nil, err
	}
	contractsDir := ResolveContractsDir(e2ePath, spec)
	bundle, err := uiclient.LoadContracts(contractsDir)
	if err != nil {
		return nil, err
	}
	sim := NewContractSimulator(spec, bundle)
	tr := uiclient.NewHttpTransport(sim.Server.URL, bundle)
	rt := uiclient.NewAppRuntime(bundle, tr, "en")
	app := tuikit.NewTUIApp(rt, 120, 40)

	return &Runner{
		spec:   spec,
		bundle: bundle,
		sim:    sim,
		app:    app,
		rt:     rt,
	}, nil
}

// Close shuts down the HTTP simulator.
func (r *Runner) Close() {
	if r.sim != nil {
		r.sim.Close()
	}
}

func (r *Runner) actorSession(name string) *uiclient.ActorSession {
	if name == "" || name == "anonymous" {
		return nil
	}
	a := r.spec.Actors[name]
	return &uiclient.ActorSession{
		Token:       "e2e-token-" + name,
		UserID:      a.UserID,
		TenantID:    a.TenantID,
		DisplayName: a.DisplayName,
		Roles:       append([]string(nil), a.Roles...),
		Scopes:      append([]string(nil), a.Scopes...),
	}
}

func (r *Runner) navigate(route string) error {
	err := r.rt.Navigate(route)
	r.app.Render()
	return err
}

// focusByTab presses real KeyTab events until predicate matches the focused widget.
func (r *Runner) focusByTab(desc string, match func(*tuikit.SemanticWidget) bool) (*tuikit.SemanticWidget, error) {
	maxTabs := len(r.app.Registry.Focusables()) + 4
	if maxTabs < 8 {
		maxTabs = 8
	}
	for i := 0; i < maxTabs; i++ {
		if w, ok := r.app.Registry.FindByID(r.app.FocusedID); ok && match(w) {
			return w, nil
		}
		r.app.HandleKey(tuikit.KeyEvent{Code: tuikit.KeyTab})
	}
	return nil, fmt.Errorf("could not reach focusable widget %s via Tab", desc)
}

func (r *Runner) typeIntoInput(opID, field, value string) error {
	_, err := r.focusByTab(fmt.Sprintf("input %s.%s", opID, field), func(w *tuikit.SemanticWidget) bool {
		return w.IsInput && w.OperationID == opID && w.FieldName == field
	})
	if err != nil {
		return err
	}
	// Clear existing buffer with real KeyDelete, then emit KeyRunes per character.
	r.app.HandleKey(tuikit.KeyEvent{Code: tuikit.KeyDelete})
	for _, ch := range value {
		r.app.HandleKey(tuikit.KeyEvent{Code: tuikit.KeyRunes, Runes: []rune{ch}})
	}
	return nil
}

func (r *Runner) pressButton(opID, hookID, label string) error {
	_, err := r.focusByTab(fmt.Sprintf("button op=%s hook=%s label=%q", opID, hookID, label), func(w *tuikit.SemanticWidget) bool {
		if !w.IsButton && w.Role != "button" {
			return false
		}
		if hookID != "" && w.HookID != hookID {
			return false
		}
		if opID != "" && w.OperationID != opID {
			return false
		}
		if label != "" && !strings.EqualFold(w.Label, label) {
			return false
		}
		return true
	})
	if err != nil {
		return err
	}
	r.app.HandleKey(tuikit.KeyEvent{Code: tuikit.KeyEnter})
	return nil
}

// 1. Witness-Coverage-Check (0 gaps across all referenced operations & custom hooks).
func (r *Runner) CheckWitnessCoverage() (int, error) {
	ops := r.bundle.ReferencedOperations()
	var missing []string
	for _, op := range ops {
		if _, ok := r.spec.Witnesses.Operations[op]; !ok {
			missing = append(missing, op)
		}
	}
	if len(missing) > 0 {
		return 0, fmt.Errorf("missing operation witnesses: %s", strings.Join(missing, ", "))
	}
	for _, page := range r.bundle.Pages {
		for _, blk := range page.Blocks {
			if blk.Kind == "custom" {
				if _, ok := r.spec.Witnesses.Hooks[blk.CustomHook]; !ok {
					return 0, fmt.Errorf("missing custom hook witness for %q", blk.CustomHook)
				}
			}
		}
	}
	return len(ops), nil
}

// 2. Layer-0 Route-Access & Scope-Gating (manager, ordersClerk, anonymous).
func (r *Runner) CheckLayer0Access() (int, error) {
	verified := 0
	r.app.Resize(120, 40)

	// Anonymous -> protected /orders redirects to /login.
	r.rt.SetSession(nil)
	_ = r.navigate("/orders")
	if r.rt.CurrentRoute != "/login" {
		return verified, fmt.Errorf("anonymous /orders routed to %q, want /login", r.rt.CurrentRoute)
	}
	verified++

	// Anonymous -> /help allowed.
	_ = r.navigate("/help")
	if r.rt.CurrentRoute != "/help" || r.rt.AccessDenied {
		return verified, fmt.Errorf("anonymous /help denied")
	}
	verified++

	// Restricted actor (ordersClerk lacks customers:read).
	r.rt.SetSession(r.actorSession(r.spec.Witnesses.RestrictedActor))
	_ = r.navigate("/orders")
	if r.rt.AccessDenied {
		return verified, fmt.Errorf("ordersClerk should access /orders")
	}
	customersLabel := r.rt.Translator.T("nav.customers")
	if _, found := r.app.Registry.FindByRoleAndName("", "link", customersLabel); found {
		return verified, fmt.Errorf("ordersClerk must NOT see nav link %q", customersLabel)
	}
	if strings.Contains(r.app.Screen.LineText(1), customersLabel) {
		return verified, fmt.Errorf("ordersClerk ScreenBuffer nav row leaked %q", customersLabel)
	}
	verified++

	_ = r.navigate("/customers")
	if !r.rt.AccessDenied || !strings.Contains(r.app.Screen.PlainText(), "Access Denied") {
		return verified, fmt.Errorf("ordersClerk accessing /customers must render Access Denied")
	}
	verified++

	// Default actor (manager) accesses all routes.
	r.rt.SetSession(r.actorSession(r.spec.Witnesses.DefaultActor))
	for _, route := range []string{"/orders", "/customers", "/composer/panel-chips"} {
		_ = r.navigate(route)
		if r.rt.AccessDenied || r.rt.CurrentRoute != route {
			return verified, fmt.Errorf("manager denied on %s (route=%s denied=%v)", route, r.rt.CurrentRoute, r.rt.AccessDenied)
		}
		verified++
	}
	return verified, nil
}

// 3. ConditionRule variants (maintenanceOn vs maintenanceOff directly on rendered ScreenBuffer).
func (r *Runner) CheckConditionVariants() error {
	r.app.Resize(120, 40)
	r.rt.SetSession(nil)

	r.sim.SetVariant("getPublicSystemStatus", "maintenanceOn")
	_ = r.navigate("/login")
	banner := "Scheduled Browser-Twin demo window"
	if !strings.Contains(r.app.Screen.PlainText(), banner) {
		return fmt.Errorf("maintenanceOn: expected %q in ScreenBuffer:\n%s", banner, r.app.Screen.PlainText())
	}

	r.sim.SetVariant("getPublicSystemStatus", "maintenanceOff")
	_ = r.navigate("/login")
	if strings.Contains(r.app.Screen.PlainText(), banner) {
		return fmt.Errorf("maintenanceOff: banner %q must NOT appear in ScreenBuffer", banner)
	}
	r.sim.SetVariant("getPublicSystemStatus", "")
	return nil
}

// 4. EN & DE i18n-Leak & Template-Leak scan over the ENTIRE rendered ScreenBuffer + Layout overlap freedom on 120x40 & 160x48!
func (r *Runner) CheckI18nAndLayout() (i18nChecks, overlapChecks, widgetsCount int, err error) {
	knownKeys := uiclient.KnownI18nKeys()
	r.sim.ResetState()

	viewports := []struct{ w, h int }{
		{120, 40},
		{160, 48},
	}

	for _, vp := range viewports {
		r.app.Resize(vp.w, vp.h)
		for _, locale := range r.spec.Locales {
			r.rt.Translator.SetLocale(locale)

			// Public routes as anonymous.
			r.rt.SetSession(nil)
			for _, route := range []string{"/login", "/help"} {
				_ = r.navigate(route)
				n, e := r.auditScreen(vp.w, vp.h, locale, route, knownKeys)
				if e != nil {
					return i18nChecks, overlapChecks, widgetsCount, e
				}
				i18nChecks++
				overlapChecks++
				widgetsCount += n
			}

			// Protected routes as manager.
			r.rt.SetSession(r.actorSession(r.spec.Witnesses.DefaultActor))
			for _, route := range []string{"/orders", "/orders/" + uiclient.DemoOrderDraft, "/customers", "/customers/" + uiclient.DemoCustAcme, "/composer/panel-chips"} {
				_ = r.navigate(route)
				n, e := r.auditScreen(vp.w, vp.h, locale, route, knownKeys)
				if e != nil {
					return i18nChecks, overlapChecks, widgetsCount, e
				}
				i18nChecks++
				overlapChecks++
				widgetsCount += n
			}
		}
	}
	r.rt.Translator.SetLocale("en")
	r.app.Resize(120, 40)
	return i18nChecks, overlapChecks, widgetsCount, nil
}

func (r *Runner) auditScreen(w, h int, locale, route string, knownKeys []string) (int, error) {
	if issues := r.app.Registry.CheckLayoutOverlaps(w, h); len(issues) > 0 {
		return 0, fmt.Errorf("layout overlap on %dx%d locale=%s route=%s:\n%s", w, h, locale, route, strings.Join(issues, "\n"))
	}

	// Scan every line of the rendered 2D ScreenBuffer.
	// On /help, faq.md intentionally documents the literal string `{{customerNumber}} – {{name}}`,
	// so strip only that documented example from template-leak checking while keeping full i18n-key scanning.
	fullText := r.app.Screen.PlainText()
	templateText := fullText
	if route == "/help" {
		templateText = strings.ReplaceAll(templateText, "{{customerNumber}}", "")
		templateText = strings.ReplaceAll(templateText, "{{name}}", "")
	}
	for _, line := range strings.Split(fullText, "\n") {
		if leaks := uiclient.FindTextLeaks(line, knownKeys, false); len(leaks) > 0 {
			return 0, fmt.Errorf("viewport=%dx%d locale=%s route=%s: %s", w, h, locale, route, strings.Join(leaks, "; "))
		}
	}
	for _, line := range strings.Split(templateText, "\n") {
		if leaks := uiclient.FindTextLeaks(line, nil, true); len(leaks) > 0 {
			return 0, fmt.Errorf("viewport=%dx%d locale=%s route=%s: %s", w, h, locale, route, strings.Join(leaks, "; "))
		}
	}

	// Also audit every dynamic semantic widget individually.
	widgets := r.app.Registry.All()
	for _, wd := range widgets {
		if wd.IsInput {
			continue
		}
		checkTemplates := wd.Kind != "markdown" && wd.Kind != "markdown-heading"
		if leaks := uiclient.FindTextLeaks(wd.Label, knownKeys, checkTemplates); len(leaks) > 0 {
			return 0, fmt.Errorf("widget %s viewport=%dx%d locale=%s route=%s: %s", wd.ID, w, h, locale, route, strings.Join(leaks, "; "))
		}
	}
	return len(widgets), nil
}

// 5. Custom-Hook Micro-Steps (semantic-node-diff, concept-live-preview, promotion-lineage-bar).
func (r *Runner) CheckCustomHookWitnesses() (int, error) {
	passed := 0
	r.app.Resize(120, 40)
	r.sim.ResetState()
	r.rt.SetSession(r.actorSession(r.spec.Witnesses.DefaultActor))
	_ = r.navigate("/composer/panel-chips")

	plain := r.app.Screen.PlainText()
	for hookID, hw := range r.spec.Witnesses.Hooks {
		for _, step := range hw.Steps {
			if step.ExpectAria == nil {
				continue
			}
			exp := step.ExpectAria
			wd, found := r.app.Registry.FindByRoleAndName(hookID, exp.Target.Role, exp.Target.Name)
			if exp.Visible != nil && *exp.Visible {
				if !found {
					return passed, fmt.Errorf("hook %q: expected %s %q not found in WidgetRegistry", hookID, exp.Target.Role, exp.Target.Name)
				}
				if !wd.Rect.InBounds(r.app.Screen.Width, r.app.Screen.Height) {
					return passed, fmt.Errorf("hook %q: widget %q rect %+v out of bounds", hookID, exp.Target.Name, wd.Rect)
				}
				// Verify the expected label text is actually painted on the 2D ScreenBuffer!
				if exp.Target.Role != "region" && !strings.Contains(plain, exp.Target.Name) {
					return passed, fmt.Errorf("hook %q: text %q not rendered on 2D ScreenBuffer:\n%s", hookID, exp.Target.Name, plain)
				}
			}
			passed++
		}
	}
	return passed, nil
}

// 6a. Execute the unmodified deepLinkMfaReturnAndCancelConfirm journey using real KeyTab/KeyRunes/KeyEnter/KeyEsc!
func (r *Runner) RunJourney(name string) (int, error) {
	j, ok := r.spec.Journeys[name]
	if !ok {
		return 0, fmt.Errorf("journey %q not found", name)
	}
	r.app.Resize(120, 40)
	r.sim.ResetState()
	r.rt.Translator.SetLocale("en")
	r.rt.ReturnURL = ""
	r.rt.ConfirmHandler = nil // Use real interactive TUI ConfirmModal!
	r.rt.SetSession(r.actorSession(j.StartActor))

	stepsRun := 0
	for idx, step := range j.Steps {
		if step.Goto != "" {
			if err := r.navigate(step.Goto); err != nil {
				return stepsRun, fmt.Errorf("journey %s step %d goto %s: %w", name, idx+1, step.Goto, err)
			}
		}
		if step.Act != nil {
			opID := step.Act.OperationID
			if step.Act.Case != "" {
				r.sim.SetNextCase(opID, step.Act.Case)
			}
			beforeCount := r.sim.CountRequests(opID)
			inputMap := r.resolveActInput(opID, step.Act.Case, step.Act.Input)
			for field, val := range inputMap {
				if err := r.typeIntoInput(opID, field, uiclient.FormatScalar(val)); err != nil {
					return stepsRun, fmt.Errorf("journey %s step %d fill %s.%s: %w", name, idx+1, opID, field, err)
				}
			}
			if err := r.pressButton(opID, "", ""); err != nil {
				return stepsRun, fmt.Errorf("journey %s step %d press %s: %w", name, idx+1, opID, err)
			}

			// Handle real interactive TUI ConfirmModal via keyboard events!
			if r.app.ConfirmModal != nil {
				if step.Act.Confirm == "dismiss" {
					// Dismiss via Cancel button with Tab/Enter or Esc!
					r.app.HandleKey(tuikit.KeyEvent{Code: tuikit.KeyEsc})
				} else if step.Act.Confirm == "accept" {
					if err := r.pressButton(opID, "", "Confirm"); err != nil {
						return stepsRun, fmt.Errorf("journey %s step %d confirm accept: %w", name, idx+1, err)
					}
				}
			}

			if step.Act.Confirm == "dismiss" && r.sim.CountRequests(opID) != beforeCount {
				return stepsRun, fmt.Errorf("journey %s step %d: confirm=dismiss must NOT send HTTP request for %s", name, idx+1, opID)
			}
		}
		if step.Expect != nil {
			if err := r.assertExpectation(step.Expect); err != nil {
				return stepsRun, fmt.Errorf("journey %s step %d expectation failed: %w", name, idx+1, err)
			}
		}
		stepsRun++
	}
	return stepsRun, nil
}

// 6b. Full TUI Composer flow via real keyboard events: Merge in test -> Ctrl+J -> Promote -> concept-map@135!
func (r *Runner) RunComposerPromotionJourney() (int, error) {
	steps := 0
	r.app.Resize(120, 40)
	r.sim.ResetState()
	r.rt.Translator.SetLocale("en")
	r.rt.ConfirmHandler = nil
	r.rt.SetSession(r.actorSession(r.spec.Witnesses.DefaultActor))
	_ = r.navigate("/composer/panel-chips")

	// Initially judge & promote must be disabled (CONFLICT) and [BLOCKED: ...] visible on ScreenBuffer.
	judgeBtn, ok := r.app.Registry.FindButton("judgeChangeSet", "", "")
	if !ok || judgeBtn.Enabled {
		return steps, fmt.Errorf("expected judgeChangeSet disabled while CONFLICT")
	}
	if !strings.Contains(r.app.Screen.PlainText(), "[BLOCKED:") {
		return steps, fmt.Errorf("expected [BLOCKED: ...] reason on ScreenBuffer while CONFLICT")
	}
	steps++

	// Step 1: Tab to "Merge in test" and press Enter.
	if err := r.pressButton("resolveChangeSetConflict", "semantic-node-diff", "Merge in test"); err != nil {
		return steps, err
	}
	cs := r.rt.PageData["activeChange"].(map[string]any)
	if uiclient.FormatScalar(cs["status"]) != "OPEN" {
		return steps, fmt.Errorf("after Merge in test: status = %v, want OPEN", cs["status"])
	}
	if r.rt.Toast == nil || r.rt.Toast.Key != "composer.conflictResolved" {
		return steps, fmt.Errorf("expected toastKey composer.conflictResolved, got %+v", r.rt.Toast)
	}
	steps++

	// Step 2: Real keyboard event Ctrl+J -> Judge!
	r.app.HandleKey(tuikit.KeyEvent{Code: tuikit.KeyCtrlJ, Ctrl: true})
	cs = r.rt.PageData["activeChange"].(map[string]any)
	if uiclient.FormatScalar(cs["status"]) != "READY" {
		return steps, fmt.Errorf("after Ctrl+J: status = %v, want READY", cs["status"])
	}
	steps++

	// Step 3: Tab to "Promote" and press Enter -> concept-map@135!
	if err := r.pressButton("promoteChangeSet", "", "Promote"); err != nil {
		return steps, err
	}
	cs = r.rt.PageData["activeChange"].(map[string]any)
	if uiclient.FormatScalar(cs["status"]) != "PROMOTED" {
		return steps, fmt.Errorf("after Promote: status = %v, want PROMOTED", cs["status"])
	}
	if uiclient.FormatScalar(cs["productiveTarget"]) != "concept-map@135" {
		return steps, fmt.Errorf("after Promote: productiveTarget = %v, want concept-map@135", cs["productiveTarget"])
	}
	if !strings.Contains(r.app.Screen.PlainText(), "concept-map@135") {
		return steps, fmt.Errorf("expected concept-map@135 rendered in ScreenBuffer lineage bar:\n%s", r.app.Screen.PlainText())
	}
	steps++
	return steps, nil
}

func (r *Runner) resolveActInput(opID, caseName string, override any) map[string]any {
	if m, ok := r.spec.ResolvePayload(override).(map[string]any); ok {
		return m
	}
	w := r.spec.Witnesses.Operations[opID]
	if caseName != "" {
		if ex, ok := w.Cases[caseName]; ok {
			if m, ok := r.spec.ResolvePayload(ex.Input).(map[string]any); ok {
				return m
			}
		}
	}
	if m, ok := r.spec.ResolvePayload(w.Input).(map[string]any); ok {
		return m
	}
	return nil
}

func (r *Runner) assertExpectation(exp *UIExpectation) error {
	if exp.Route != "" && r.rt.CurrentRoute != exp.Route {
		return fmt.Errorf("route = %q, want %q", r.rt.CurrentRoute, exp.Route)
	}
	if exp.PageKey != "" && r.rt.CurrentPageKey != exp.PageKey {
		return fmt.Errorf("pageKey = %q, want %q", r.rt.CurrentPageKey, exp.PageKey)
	}
	if exp.PageState != "" && r.rt.PageState != exp.PageState {
		return fmt.Errorf("pageState = %q, want %q", r.rt.PageState, exp.PageState)
	}
	if exp.ToastKey != "" {
		if r.rt.Toast == nil || r.rt.Toast.Key != exp.ToastKey {
			return fmt.Errorf("toastKey mismatch: got %+v, want %q", r.rt.Toast, exp.ToastKey)
		}
	}
	if exp.Badge != nil {
		badge, found := r.app.Registry.FindBadge(exp.Badge.Field)
		if !found {
			return fmt.Errorf("badge widget for field %q not found", exp.Badge.Field)
		}
		if badge.Label != exp.Badge.Value {
			return fmt.Errorf("badge[%s] label = %q, want %q", exp.Badge.Field, badge.Label, exp.Badge.Value)
		}
		if exp.Badge.Tone != "" && badge.Tone != exp.Badge.Tone {
			return fmt.Errorf("badge[%s] tone = %q, want %q", exp.Badge.Field, badge.Tone, exp.Badge.Tone)
		}
		if !strings.Contains(r.app.Screen.RegionText(badge.Rect), exp.Badge.Value) {
			return fmt.Errorf("badge[%s] value %q not painted inside ScreenBuffer rect %+v", exp.Badge.Field, exp.Badge.Value, badge.Rect)
		}
	}
	if exp.HasAllowed {
		var got []string
		for _, w := range r.app.Registry.All() {
			if w.Slot == "header" && w.IsButton && w.OperationID != "" && w.Enabled {
				got = append(got, w.OperationID)
			}
		}
		if len(got) != len(exp.AllowedFlows) {
			return fmt.Errorf("allowedFlows = %v, want %v", got, exp.AllowedFlows)
		}
		for _, want := range exp.AllowedFlows {
			if !slices.Contains(got, want) {
				return fmt.Errorf("allowedFlows = %v missing %q", got, want)
			}
		}
	}
	return nil
}
