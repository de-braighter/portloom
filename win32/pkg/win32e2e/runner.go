//go:build windows

package win32e2e

import (
	"fmt"
	"runtime"
	"slices"
	"strings"

	"portloom.dev/portloom-win32/pkg/uiclient"
	"portloom.dev/portloom-win32/pkg/win32kit"
)

// SuiteReport summarizes all 6 native Win32 UI-E2E verification gates.
type SuiteReport struct {
	WitnessCoverageOK int
	RoutesVerified    int
	ControlsInspected int
	I18nChecks        int
	HookStepsPassed   int
	JourneySteps      int
	ComposerSteps     int
}

// Runner drives the real offscreen native Win32 AppWindow against the local HTTP ContractSimulator.
// All Win32 HWND operations are serialized onto a single OS-locked owner thread.
type Runner struct {
	spec   *E2ESpec
	bundle *uiclient.ContractBundle
	sim    *ContractSimulator
	win    *win32kit.AppWindow
	rt     *uiclient.AppRuntime

	uiQueue chan func()
	uiDone  chan struct{}
}

// NewRunner wires the unmodified E2ESpec, ContractSimulator, HttpTransport, AppRuntime, and real offscreen Win32 AppWindow.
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
	win := win32kit.NewAppWindow(rt)

	r := &Runner{
		spec:    spec,
		bundle:  bundle,
		sim:     sim,
		win:     win,
		rt:      rt,
		uiQueue: make(chan func()),
		uiDone:  make(chan struct{}),
	}

	ready := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(r.uiDone)
		if err := win.Create("Portloom Win32 E2E Harness", 1280, 800, true); err != nil {
			ready <- err
			return
		}
		ready <- nil
		for fn := range r.uiQueue {
			fn()
		}
		win.Destroy()
	}()

	if err := <-ready; err != nil {
		sim.Close()
		return nil, err
	}
	return r, nil
}

func (r *Runner) onUI(fn func() error) error {
	res := make(chan error, 1)
	r.uiQueue <- func() {
		res <- fn()
	}
	return <-res
}

// Close destroys the native Win32 HWND on its owner thread and shuts down the HTTP simulator.
func (r *Runner) Close() {
	if r.uiQueue != nil {
		close(r.uiQueue)
		<-r.uiDone
		r.uiQueue = nil
	}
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
	r.win.Rebuild()
	r.win.PumpMessages()
	return err
}

// 1. Witness-Coverage-Check (0 gaps across every operation & custom hook in ui.portloom.yaml).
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

// 2. Layer-0 Route-Access & Scope-Gating (manager vs ordersClerk vs anonymous).
func (r *Runner) CheckLayer0Access() (int, error) {
	verified := 0
	err := r.onUI(func() error {
		// Anonymous hits protected /orders -> must redirect to /login.
		r.rt.SetSession(nil)
		_ = r.navigate("/orders")
		if r.rt.CurrentRoute != "/login" {
			return fmt.Errorf("anonymous /orders routed to %q, want /login", r.rt.CurrentRoute)
		}
		verified++

		// Anonymous hits /help -> public, allowed!
		_ = r.navigate("/help")
		if r.rt.CurrentRoute != "/help" || r.rt.AccessDenied {
			return fmt.Errorf("anonymous /help denied")
		}
		verified++

		// Restricted actor (ordersClerk lacks customers:read).
		r.rt.SetSession(r.actorSession(r.spec.Witnesses.RestrictedActor))
		_ = r.navigate("/orders")
		if r.rt.AccessDenied {
			return fmt.Errorf("ordersClerk should access /orders")
		}
		// Verify Customers nav link HWND is NOT rendered for ordersClerk!
		customersLabel := r.rt.Translator.T("nav.customers")
		if _, found := r.win.Registry().FindByRoleAndName("", "link", customersLabel); found {
			return fmt.Errorf("ordersClerk must NOT see nav link %q", customersLabel)
		}
		verified++

		_ = r.navigate("/customers")
		if !r.rt.AccessDenied {
			return fmt.Errorf("ordersClerk accessing /customers must be denied")
		}
		verified++

		// Default actor (manager) sees all nav links and accesses /orders, /customers, /composer/panel-chips.
		r.rt.SetSession(r.actorSession(r.spec.Witnesses.DefaultActor))
		for _, route := range []string{"/orders", "/customers", "/composer/panel-chips"} {
			_ = r.navigate(route)
			if r.rt.AccessDenied || r.rt.CurrentRoute != route {
				return fmt.Errorf("manager denied on %s (route=%s denied=%v)", route, r.rt.CurrentRoute, r.rt.AccessDenied)
			}
			verified++
		}
		return nil
	})
	return verified, err
}

// 3. ConditionRule variants (maintenanceOn vs maintenanceOff on real Win32 /login HWND).
func (r *Runner) CheckConditionVariants() error {
	return r.onUI(func() error {
		r.rt.SetSession(nil)

		r.sim.SetVariant("getPublicSystemStatus", "maintenanceOn")
		_ = r.navigate("/login")
		banner := "Scheduled Browser-Twin demo window"
		if !r.anyControlTextContains(banner) {
			return fmt.Errorf("maintenanceOn: expected Win32 HWND text containing %q", banner)
		}

		r.sim.SetVariant("getPublicSystemStatus", "maintenanceOff")
		_ = r.navigate("/login")
		if r.anyControlTextContains(banner) {
			return fmt.Errorf("maintenanceOff: banner %q must NOT be visible in Win32 HWNDs", banner)
		}
		r.sim.SetVariant("getPublicSystemStatus", "")
		return nil
	})
}

// 4. EN & DE i18n-Leak & Template-Leak check over ALL real Win32 GetWindowTextW strings.
func (r *Runner) CheckI18nLeaks() (checks int, totalControls int, err error) {
	knownKeys := uiclient.KnownI18nKeys()
	r.sim.ResetState()

	err = r.onUI(func() error {
		for _, locale := range r.spec.Locales {
			r.rt.Translator.SetLocale(locale)
			// Public routes as anonymous.
			r.rt.SetSession(nil)
			for _, route := range []string{"/login", "/help"} {
				_ = r.navigate(route)
				n, leakErr := r.scanAllHWNDTexts(locale, route, knownKeys)
				if leakErr != nil {
					return leakErr
				}
				checks++
				totalControls += n
			}
			// Protected routes as manager.
			r.rt.SetSession(r.actorSession(r.spec.Witnesses.DefaultActor))
			for _, route := range []string{"/orders", "/orders/" + uiclient.DemoOrderDraft, "/customers", "/composer/panel-chips"} {
				_ = r.navigate(route)
				n, leakErr := r.scanAllHWNDTexts(locale, route, knownKeys)
				if leakErr != nil {
					return leakErr
				}
				checks++
				totalControls += n
			}
		}
		r.rt.Translator.SetLocale("en")
		return nil
	})
	return checks, totalControls, err
}

func (r *Runner) scanAllHWNDTexts(locale, route string, knownKeys []string) (int, error) {
	ctrls := r.win.Registry().All()
	for _, c := range ctrls {
		if c.IsInput {
			continue
		}
		txt := win32kit.GetWindowText(c.HWND)
		// Static Markdown editorial prose (e.g. faq.md documenting labelTemplate syntax) is scanned for i18n key leaks only;
		// all dynamic UI controls are scanned for both i18n key leaks and unresolved {{...}} template leaks.
		checkTemplates := c.Kind != "markdown" && c.Kind != "markdown-heading"
		if leaks := uiclient.FindTextLeaks(txt, knownKeys, checkTemplates); len(leaks) > 0 {
			return 0, fmt.Errorf("locale=%s route=%s: %s", locale, route, strings.Join(leaks, "; "))
		}
	}
	return len(ctrls), nil
}

// 5. Custom-Hook Micro-Steps (semantic-node-diff, concept-live-preview, promotion-lineage-bar).
func (r *Runner) CheckCustomHookWitnesses() (int, error) {
	passed := 0
	err := r.onUI(func() error {
		r.sim.ResetState()
		r.rt.SetSession(r.actorSession(r.spec.Witnesses.DefaultActor))
		_ = r.navigate("/composer/panel-chips")

		for hookID, hw := range r.spec.Witnesses.Hooks {
			for _, step := range hw.Steps {
				if step.ExpectAria == nil {
					continue
				}
				exp := step.ExpectAria
				ctrl, found := r.win.Registry().FindByRoleAndName(hookID, exp.Target.Role, exp.Target.Name)
				if exp.Visible != nil && *exp.Visible {
					if !found {
						return fmt.Errorf("hook %q: expected %s %q not found in Win32 ControlRegistry", hookID, exp.Target.Role, exp.Target.Name)
					}
					if !win32kit.IsWindowVisible(ctrl.HWND) {
						return fmt.Errorf("hook %q: HWND for %s %q is not visible", hookID, exp.Target.Role, exp.Target.Name)
					}
				}
				passed++
			}
		}
		return nil
	})
	return passed, err
}

// 6a. Execute the unmodified deepLinkMfaReturnAndCancelConfirm journey against real Win32 HWNDs!
func (r *Runner) RunJourney(name string) (int, error) {
	j, ok := r.spec.Journeys[name]
	if !ok {
		return 0, fmt.Errorf("journey %q not found", name)
	}
	stepsRun := 0
	err := r.onUI(func() error {
		r.sim.ResetState()
		r.rt.Translator.SetLocale("en")
		r.rt.ReturnURL = ""
		r.rt.SetSession(r.actorSession(j.StartActor))

		for idx, step := range j.Steps {
			if step.Goto != "" {
				if err := r.navigate(step.Goto); err != nil {
					return fmt.Errorf("journey %s step %d goto %s: %w", name, idx+1, step.Goto, err)
				}
			}
			if step.Act != nil {
				opID := step.Act.OperationID
				if step.Act.Case != "" {
					r.sim.SetNextCase(opID, step.Act.Case)
				}
				// Configure confirmation handler for accept/dismiss step.
				if step.Act.Confirm != "" {
					accept := step.Act.Confirm == "accept"
					r.rt.ConfirmHandler = func(_, _ string) bool { return accept }
				}
				beforeCount := r.sim.CountRequests(opID)
				inputMap := r.resolveActInput(opID, step.Act.Case, step.Act.Input)
				for field, val := range inputMap {
					if editHWND, found := r.win.Registry().FindInput(opID, field); found {
						win32kit.SetWindowText(editHWND, uiclient.FormatScalar(val))
					}
				}
				btn, found := r.win.Registry().FindButton(opID, "", "")
				if !found {
					return fmt.Errorf("journey %s step %d: button for operation %q not found in Win32 HWND registry", name, idx+1, opID)
				}
				win32kit.SendButtonClick(btn.HWND)
				r.win.PumpMessages()

				if step.Act.Confirm == "dismiss" && r.sim.CountRequests(opID) != beforeCount {
					return fmt.Errorf("journey %s step %d: confirm=dismiss must NOT send HTTP request for %s", name, idx+1, opID)
				}
			}
			if step.Expect != nil {
				if err := r.assertExpectation(step.Expect); err != nil {
					return fmt.Errorf("journey %s step %d expectation failed: %w", name, idx+1, err)
				}
			}
			stepsRun++
		}
		return nil
	})
	return stepsRun, err
}

// 6b. Native Win32 Composer journey: Merge in test -> Ctrl+J -> Promote!
func (r *Runner) RunComposerPromotionJourney() (int, error) {
	steps := 0
	err := r.onUI(func() error {
		r.sim.ResetState()
		r.rt.Translator.SetLocale("en")
		r.rt.SetSession(r.actorSession(r.spec.Witnesses.DefaultActor))
		_ = r.navigate("/composer/panel-chips")

		// Initially judge & promote must be disabled (CONFLICT).
		judgeBtn, ok := r.win.Registry().FindButton("judgeChangeSet", "", "")
		if !ok || win32kit.IsWindowEnabled(judgeBtn.HWND) {
			return fmt.Errorf("expected judgeChangeSet button disabled while CONFLICT")
		}
		steps++

		// Step 1: Click real Win32 "Merge in test" button inside semantic-node-diff!
		mergeBtn, ok := r.win.Registry().FindButton("resolveChangeSetConflict", "semantic-node-diff", "Merge in test")
		if !ok {
			return fmt.Errorf("Merge in test button not found in semantic-node-diff")
		}
		win32kit.SendButtonClick(mergeBtn.HWND)
		r.win.PumpMessages()
		cs := r.rt.PageData["activeChange"].(map[string]any)
		if uiclient.FormatScalar(cs["status"]) != "OPEN" {
			return fmt.Errorf("after Merge in test: status = %v, want OPEN", cs["status"])
		}
		if r.rt.Toast == nil || r.rt.Toast.Key != "composer.conflictResolved" {
			return fmt.Errorf("expected toastKey composer.conflictResolved, got %+v", r.rt.Toast)
		}
		steps++

		// Step 2: Dispatch real Win32 keyboard shortcut Ctrl+J -> Judge!
		r.win.DispatchShortcut(win32kit.VK_J, true)
		cs = r.rt.PageData["activeChange"].(map[string]any)
		if uiclient.FormatScalar(cs["status"]) != "READY" {
			return fmt.Errorf("after Ctrl+J: status = %v, want READY", cs["status"])
		}
		steps++

		// Step 3: Click real Win32 "Promote" button!
		promoteBtn, ok := r.win.Registry().FindButton("promoteChangeSet", "", "")
		if !ok || !win32kit.IsWindowEnabled(promoteBtn.HWND) {
			return fmt.Errorf("expected promoteChangeSet button enabled after Judge")
		}
		win32kit.SendButtonClick(promoteBtn.HWND)
		r.win.PumpMessages()
		cs = r.rt.PageData["activeChange"].(map[string]any)
		if uiclient.FormatScalar(cs["status"]) != "PROMOTED" {
			return fmt.Errorf("after Promote: status = %v, want PROMOTED", cs["status"])
		}
		if uiclient.FormatScalar(cs["productiveTarget"]) != "concept-map@135" {
			return fmt.Errorf("after Promote: productiveTarget = %v, want concept-map@135", cs["productiveTarget"])
		}
		steps++
		return nil
	})
	return steps, err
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
		badge, found := r.win.Registry().FindBadge(exp.Badge.Field)
		if !found {
			return fmt.Errorf("badge HWND for field %q not found", exp.Badge.Field)
		}
		got := win32kit.GetWindowText(badge.HWND)
		if got != exp.Badge.Value {
			return fmt.Errorf("badge[%s] text = %q, want %q", exp.Badge.Field, got, exp.Badge.Value)
		}
		if exp.Badge.Tone != "" && badge.Tone != exp.Badge.Tone {
			return fmt.Errorf("badge[%s] tone = %q, want %q", exp.Badge.Field, badge.Tone, exp.Badge.Tone)
		}
	}
	if exp.HasAllowed {
		var got []string
		for _, c := range r.win.Registry().All() {
			if c.Slot == "header" && c.IsButton && c.OperationID != "" && win32kit.IsWindowEnabled(c.HWND) {
				got = append(got, c.OperationID)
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

func (r *Runner) anyControlTextContains(needle string) bool {
	for _, c := range r.win.Registry().All() {
		if strings.Contains(win32kit.GetWindowText(c.HWND), needle) {
			return true
		}
	}
	return false
}
