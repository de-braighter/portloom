package tuikit

import (
	"fmt"
	"slices"
	"strings"

	"portloom.dev/portloom-tui/pkg/uiclient"
)

// ConfirmModalState tracks an interactive confirmation dialog before a confirmKey-guarded action.
type ConfirmModalState struct {
	OperationID string
	Message     string
	OnConfirm   func()
}

// CreateModalState tracks draft inputs for the desugared orders create dialog.
type CreateModalState struct {
	OperationID string
	OnSuccess   *uiclient.Reaction
}

// TUIApp orchestrates Portloom AppRuntime rendering and keyboard interaction on a 2D ScreenBuffer.
type TUIApp struct {
	Runtime  *uiclient.AppRuntime
	Screen   *ScreenBuffer
	Registry *WidgetRegistry

	FocusedID         string
	Inputs            map[string]string
	SelectedTableRow  int
	SelectedChangeIdx int
	ConfirmModal      *ConfirmModalState
	QuitRequested     bool

	lastRoute         string
	lastPageState     string
	lastModalSignature string

	OnToggleTransport func() string
}

// NewTUIApp constructs a TUIApp bound to rt with initial viewport dimensions width x height.
func NewTUIApp(rt *uiclient.AppRuntime, width, height int) *TUIApp {
	app := &TUIApp{
		Runtime:  rt,
		Screen:   NewScreenBuffer(width, height),
		Registry: NewWidgetRegistry(),
		Inputs:   map[string]string{},
	}
	return app
}

// Resize updates the virtual terminal viewport dimensions and re-renders.
func (a *TUIApp) Resize(width, height int) {
	a.Screen.Resize(width, height)
	a.Render()
}

// InputValue reads the current text buffer for opID + fieldName.
func (a *TUIApp) InputValue(opID, fieldName string) string {
	return a.Inputs[opID+":"+fieldName]
}

// SetInputValue sets the text buffer for opID + fieldName.
func (a *TUIApp) SetInputValue(opID, fieldName, val string) {
	a.Inputs[opID+":"+fieldName] = val
}

// RequestAction executes opID directly, or opens ConfirmModal when confirmKey is set and no
// programmatic Runtime.ConfirmHandler has been installed.
func (a *TUIApp) RequestAction(opID string, pathParams map[string]string, body map[string]any, onSuccess *uiclient.Reaction, confirmKey string) {
	if confirmKey != "" && a.Runtime.ConfirmHandler == nil {
		msg := a.Runtime.Translator.T(confirmKey)
		paramsCopy := map[string]string{}
		for k, v := range pathParams {
			paramsCopy[k] = v
		}
		bodyCopy := uiclient.CloneMap(body)
		a.ConfirmModal = &ConfirmModalState{
			OperationID: opID,
			Message:     msg,
			OnConfirm: func() {
				_, _ = a.Runtime.ExecuteAction(opID, paramsCopy, bodyCopy, onSuccess, "")
			},
		}
		a.FocusedID = "modal:cancel"
		return
	}
	_, _ = a.Runtime.ExecuteAction(opID, pathParams, body, onSuccess, confirmKey)
}

// Render redraws the entire frame onto Screen and repopulates Registry with exact bounding boxes.
func (a *TUIApp) Render() {
	// Reset focus when route, pageState, or modal state transitions.
	modalSig := ""
	if a.ConfirmModal != nil {
		modalSig = "confirm:" + a.ConfirmModal.OperationID
	} else if a.Runtime.OpenDialog != "" {
		modalSig = "dialog:" + a.Runtime.OpenDialog
	}
	routeChanged := a.lastRoute != a.Runtime.CurrentRoute || a.lastPageState != a.Runtime.PageState
	modalChanged := a.lastModalSignature != modalSig
	if routeChanged {
		a.SelectedTableRow = 0
		a.syncSelectedChangeIdx()
	}
	a.lastRoute = a.Runtime.CurrentRoute
	a.lastPageState = a.Runtime.PageState
	a.lastModalSignature = modalSig

	// First pass builds registry & determines valid focusables.
	a.renderFrame(routeChanged || modalChanged)
	// Ensure FocusedID points at a live focusable widget; if it changed, re-render once so highlight is exact.
	if a.ensureValidFocus(routeChanged || modalChanged) {
		a.renderFrame(false)
	}
}

func (a *TUIApp) syncSelectedChangeIdx() {
	if a.Runtime.CurrentPageKey != "composer" {
		return
	}
	id := a.Runtime.CurrentParams["id"]
	if id == "" {
		return
	}
	items := a.findComposerListItems()
	for i, it := range items {
		if uiclient.FormatScalar(it["id"]) == id {
			a.SelectedChangeIdx = i
			return
		}
	}
}

func (a *TUIApp) ensureValidFocus(preferDefault bool) bool {
	focusables := a.Registry.Focusables()
	if len(focusables) == 0 {
		if a.FocusedID != "" {
			a.FocusedID = ""
			return true
		}
		return false
	}
	if !preferDefault {
		for _, w := range focusables {
			if w.ID == a.FocusedID {
				return false
			}
		}
	} else {
		for _, w := range focusables {
			if w.ID == a.FocusedID {
				return false
			}
		}
	}
	// Prefer first input on forms (e.g. login / MFA / create modal), or Cancel on confirm modal, else first focusable.
	target := focusables[0].ID
	if a.ConfirmModal != nil {
		for _, w := range focusables {
			if w.ID == "modal:cancel" {
				target = w.ID
				break
			}
		}
	} else {
		for _, w := range focusables {
			if w.IsInput {
				target = w.ID
				break
			}
		}
	}
	if a.FocusedID != target {
		a.FocusedID = target
		return true
	}
	return false
}

func (a *TUIApp) renderFrame(_ bool) {
	a.Screen.Clear(ColorBgCanvas)
	a.Registry.Reset()

	w := a.Screen.Width
	h := a.Screen.Height

	page, hasPage := a.Runtime.CurrentPage()
	if !hasPage {
		a.renderNavBar(w)
		box := Rect{X: 2, Y: 4, W: max(20, w-4), H: max(5, h-7)}
		a.Screen.DrawBox(box, "Portloom", Style{FG: ColorDanger, BG: ColorBgSurface}, Style{FG: ColorDanger, BG: ColorBgSurface, Bold: true}, ColorBgSurface)
		a.Screen.DrawWrapped(box.X+2, box.Y+2, box.W-4, box.H-3, a.Runtime.ErrorBanner, Style{FG: ColorDanger, BG: ColorBgSurface})
		a.renderFooterBars(w, h)
		return
	}

	if a.Runtime.AccessDenied {
		a.renderNavBar(w)
		a.renderAccessDenied(w, h)
		a.renderFooterBars(w, h)
		return
	}

	switch page.EffectiveShell() {
	case "split-showcase":
		a.renderSplitShowcase(page, w, h)
	case "public-content":
		a.renderPublicContent(page, w, h)
	case "custom.studio-workbench":
		a.renderComposerWorkbench(page, w, h)
	default:
		a.renderNavBar(w)
		a.renderAppWorkspace(page, w, h)
	}

	a.renderFooterBars(w, h)

	if a.ConfirmModal != nil {
		a.renderConfirmModal(w, h)
	} else if a.Runtime.OpenDialog == "create" {
		a.renderCreateOrderModal(page, w, h)
	}
}

// HandleKey processes one decoded keyboard event and re-renders the ScreenBuffer.
func (a *TUIApp) HandleKey(ev KeyEvent) bool {
	if ev.Code == KeyNone {
		return false
	}

	switch ev.Code {
	case KeyCtrlQ, KeyCtrlC:
		a.QuitRequested = true
		return true
	case KeyCtrlL:
		if a.Runtime.Translator.Locale() == "en" {
			a.Runtime.Translator.SetLocale("de")
		} else {
			a.Runtime.Translator.SetLocale("en")
		}
		a.Render()
		return true
	case KeyCtrlT:
		if a.OnToggleTransport != nil {
			a.OnToggleTransport()
			a.Render()
			return true
		}
	case KeyCtrlR:
		_ = a.Runtime.RefreshData()
		a.Render()
		return true
	case KeyCtrlJ:
		if a.ConfirmModal == nil && a.Runtime.OpenDialog == "" {
			_, _, _ = a.Runtime.TriggerShortcut("Ctrl+J")
			a.Render()
			return true
		}
	case KeyEsc:
		if a.ConfirmModal != nil {
			a.ConfirmModal = nil
			a.Render()
			return true
		}
		if a.Runtime.OpenDialog != "" {
			a.Runtime.OpenDialog = ""
			a.Runtime.FieldErrors = map[string][]string{}
			a.Render()
			return true
		}
		a.Runtime.Toast = nil
		a.Runtime.ErrorBanner = ""
		a.Render()
		return true
	case KeyTab:
		a.moveFocus(1)
		a.Render()
		return true
	case KeyShiftTab:
		a.moveFocus(-1)
		a.Render()
		return true
	}

	focused, hasFocus := a.Registry.FindByID(a.FocusedID)

	if ev.Code == KeyUp || ev.Code == KeyDown {
		if a.handleVerticalArrow(ev.Code, focused) {
			a.Render()
			return true
		}
		if ev.Code == KeyDown {
			a.moveFocus(1)
		} else {
			a.moveFocus(-1)
		}
		a.Render()
		return true
	}
	if ev.Code == KeyLeft || ev.Code == KeyRight {
		if ev.Code == KeyRight {
			a.moveFocus(1)
		} else {
			a.moveFocus(-1)
		}
		a.Render()
		return true
	}

	if hasFocus && focused.IsInput {
		key := focused.OperationID + ":" + focused.FieldName
		switch ev.Code {
		case KeyBackspace:
			cur := []rune(a.Inputs[key])
			if len(cur) > 0 {
				a.Inputs[key] = string(cur[:len(cur)-1])
				delete(a.Runtime.FieldErrors, focused.FieldName)
			}
			a.Render()
			return true
		case KeyDelete:
			a.Inputs[key] = ""
			delete(a.Runtime.FieldErrors, focused.FieldName)
			a.Render()
			return true
		case KeyRunes:
			a.Inputs[key] += string(ev.Runes)
			delete(a.Runtime.FieldErrors, focused.FieldName)
			a.Render()
			return true
		case KeyEnter:
			if focused.OnActivate != nil {
				focused.OnActivate()
			} else {
				// Pressing Enter inside a form input submits the matching operation's button.
				a.activateSubmitForOperation(focused.OperationID)
			}
			a.Render()
			return true
		}
	}

	if ev.Code == KeyEnter {
		if hasFocus && focused.Enabled && focused.OnActivate != nil {
			focused.OnActivate()
			a.Render()
			return true
		}
		return false
	}

	if ev.Code == KeyRunes && len(ev.Runes) == 1 && a.ConfirmModal == nil && a.Runtime.OpenDialog == "" {
		ch := ev.Runes[0]
		if ch >= '1' && ch <= '9' {
			idx := int(ch - '1')
			nav := a.Runtime.VisibleNavigation()
			if idx < len(nav) {
				_ = a.Runtime.Navigate(nav[idx].To)
				a.Render()
				return true
			}
		}
	}
	return false
}

func (a *TUIApp) handleVerticalArrow(code KeyCode, focused *SemanticWidget) bool {
	if a.ConfirmModal != nil || a.Runtime.OpenDialog != "" {
		return false
	}
	if a.Runtime.CurrentPageKey == "composer" && focused != nil && strings.HasPrefix(focused.ID, "cs:") {
		items := a.findComposerListItems()
		if len(items) == 0 {
			return false
		}
		if code == KeyDown && a.SelectedChangeIdx < len(items)-1 {
			a.SelectedChangeIdx++
		} else if code == KeyUp && a.SelectedChangeIdx > 0 {
			a.SelectedChangeIdx--
		}
		a.FocusedID = "cs:" + uiclient.FormatScalar(items[a.SelectedChangeIdx]["id"])
		return true
	}
	page, ok := a.Runtime.CurrentPage()
	if !ok {
		return false
	}
	if strings.HasSuffix(page.Key, "List") && (focused == nil || strings.HasPrefix(focused.ID, "row:")) {
		items := uiclient.ExtractItems(a.Runtime.PageData["items"])
		if len(items) == 0 {
			return false
		}
		if code == KeyDown && a.SelectedTableRow < len(items)-1 {
			a.SelectedTableRow++
		} else if code == KeyUp && a.SelectedTableRow > 0 {
			a.SelectedTableRow--
		}
		a.FocusedID = fmt.Sprintf("row:%d", a.SelectedTableRow)
		return true
	}
	return false
}

func (a *TUIApp) activateSubmitForOperation(opID string) {
	if opID == "" {
		return
	}
	for _, w := range a.Registry.Focusables() {
		if w.IsButton && w.OperationID == opID && w.OnActivate != nil {
			w.OnActivate()
			return
		}
	}
}

func (a *TUIApp) moveFocus(delta int) {
	focusables := a.Registry.Focusables()
	if len(focusables) == 0 {
		a.FocusedID = ""
		return
	}
	idx := -1
	for i, w := range focusables {
		if w.ID == a.FocusedID {
			idx = i
			break
		}
	}
	if idx < 0 {
		if delta >= 0 {
			a.FocusedID = focusables[0].ID
		} else {
			a.FocusedID = focusables[len(focusables)-1].ID
		}
		return
	}
	next := (idx + delta + len(focusables)) % len(focusables)
	a.FocusedID = focusables[next].ID
}

func (a *TUIApp) registerWidget(w *SemanticWidget) *SemanticWidget {
	if w.PageKey == "" {
		w.PageKey = a.Runtime.CurrentPageKey
	}
	if w.PageState == "" {
		w.PageState = a.Runtime.PageState
	}
	w.Visible = true
	return a.Registry.Register(w)
}

func (a *TUIApp) drawButton(x, y, maxW int, label, tone string, enabled, filled bool, meta *SemanticWidget) int {
	text := "[ " + label + " ]"
	if len([]rune(text)) > maxW && len([]rune(label))+2 <= maxW {
		text = "[" + label + "]"
	}
	if !enabled {
		text = "  " + label + "  "
		if len([]rune(text)) > maxW && len([]rune(label)) <= maxW {
			text = label
		}
	}
	runes := []rune(text)
	if len(runes) > maxW && maxW >= 4 {
		text = "[ " + TruncateRunes(label, maxW-4) + " ]"
		if !enabled {
			text = " " + TruncateRunes(label, maxW-2) + " "
		}
		runes = []rune(text)
	}
	bw := len(runes)
	focused := meta != nil && meta.ID != "" && a.FocusedID == meta.ID && enabled && a.isFocusInteractive(meta)
	fg, bg, _ := ToneColors(tone)
	st := Style{FG: fg, BG: bg, Bold: filled || tone == "primary"}
	if !enabled {
		st = Style{FG: ColorTextDim, BG: ColorBgSubcard, Dim: true}
	} else if focused {
		st = Style{FG: ColorTextInverse, BG: ColorCyan, Bold: true}
	} else if filled {
		st = Style{FG: ColorTextInverse, BG: fg, Bold: true}
	}
	a.Screen.DrawTextRaw(x, y, maxW, text, st)
	if meta != nil {
		meta.IsButton = true
		if meta.Role == "" {
			meta.Role = "button"
		}
		meta.Enabled = enabled
		meta.Focusable = enabled
		meta.Tone = tone
		meta.Rect = Rect{X: x, Y: y, W: bw, H: 1}
		a.registerWidget(meta)
	}
	return bw
}

func (a *TUIApp) drawInput(x, y, w int, opID, fieldName, label, placeholder string, isPassword, modalLayer bool) int {
	if w < 10 {
		return 0
	}
	id := "input:" + opID + ":" + fieldName
	if modalLayer {
		id = "modal:input:" + opID + ":" + fieldName
	}
	focused := a.FocusedID == id && a.isFocusInteractive(&SemanticWidget{ModalLayer: modalLayer})
	errs := a.Runtime.FieldErrors[fieldName]
	invalid := len(errs) > 0

	lblSt := Style{FG: ColorTextMuted, BG: ColorBgSurface}
	if focused {
		lblSt = Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}
	}
	if invalid {
		lblSt = Style{FG: ColorDanger, BG: ColorBgSurface, Bold: true}
	}
	a.Screen.DrawText(x, y, w, label, lblSt)

	val := a.InputValue(opID, fieldName)
	display := val
	isPlaceholder := false
	if display == "" {
		display = placeholder
		isPlaceholder = true
	} else if isPassword {
		display = strings.Repeat("•", len([]rune(display)))
	}

	prefix := "  "
	bg := ColorBgInput
	fg := ColorText
	if focused {
		prefix = "▸▏"
		bg = ColorCyanDim
	}
	if invalid {
		prefix = "! "
		bg = ColorDangerBg
	}
	if isPlaceholder {
		fg = ColorTextDim
	}
	fieldSt := Style{FG: fg, BG: bg}
	prefixSt := Style{FG: ColorCyan, BG: bg, Bold: true}
	if invalid {
		prefixSt = Style{FG: ColorDanger, BG: bg, Bold: true}
	}
	a.Screen.FillRect(Rect{X: x, Y: y + 1, W: w, H: 1}, ' ', fieldSt)
	a.Screen.DrawTextRaw(x, y+1, 2, prefix, prefixSt)
	drawn := a.Screen.DrawText(x+2, y+1, w-3, display, fieldSt)
	if focused && !isPlaceholder && x+2+drawn < x+w {
		a.Screen.SetCell(x+2+drawn, y+1, '▏', Style{FG: ColorCyan, BG: bg, Bold: true})
	}

	a.registerWidget(&SemanticWidget{
		ID:          id,
		Kind:        "input",
		OperationID: opID,
		FieldName:   fieldName,
		Role:        "textbox",
		Label:       label,
		Invalid:     invalid,
		Enabled:     true,
		IsInput:     true,
		Focusable:   true,
		ModalLayer:  modalLayer,
		Rect:        Rect{X: x, Y: y + 1, W: w, H: 1},
	})

	used := 2
	if invalid {
		errLine := "  ✗ " + errs[0]
		a.Screen.DrawText(x, y+2, w, errLine, Style{FG: ColorDanger, BG: ColorBgSurface})
		used = 3
	}
	return used
}

func (a *TUIApp) isFocusInteractive(meta *SemanticWidget) bool {
	if a.ConfirmModal != nil || a.Runtime.OpenDialog != "" {
		return meta.ModalLayer
	}
	return true
}

func (a *TUIApp) renderNavBar(w int) {
	tr := a.Runtime.Translator
	bar := Rect{X: 0, Y: 0, W: w, H: 3}
	a.Screen.DrawBox(bar, "", Style{FG: ColorBorder, BG: ColorBgSurface}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	brandSt := Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}
	a.Screen.DrawTextRaw(2, 1, 12, "◆ PORTLOOM", brandSt)
	a.Screen.SetCell(13, 1, '│', Style{FG: ColorBorderLight, BG: ColorBgSurface})

	// Build right-side chrome first so we know exact maxX for navigation items.
	rx := w - 2
	if a.Runtime.Session != nil {
		outLabel := "Sign out"
		if tr.Locale() == "de" {
			outLabel = "Abmelden"
		}
		bw := len([]rune("[ " + outLabel + " ]"))
		rx -= bw
		a.drawButton(rx, 1, bw, outLabel, "neutral", true, false, &SemanticWidget{
			ID: "chrome:logout", Kind: "button", Label: outLabel,
			OnActivate: func() { a.Runtime.ClearSession() },
		})
		rx -= 1
	}

	trName := TruncateRunes(a.Runtime.Transport.Name(), 12)
	trText := "[" + trName + "]"
	trW := len([]rune(trText))
	rx -= trW
	trEnabled := a.OnToggleTransport != nil
	trSt := Style{FG: ColorTextMuted, BG: ColorBgSubcard}
	if a.FocusedID == "chrome:transport" && trEnabled {
		trSt = Style{FG: ColorTextInverse, BG: ColorCyan, Bold: true}
	}
	a.Screen.DrawTextRaw(rx, 1, trW, trText, trSt)
	a.registerWidget(&SemanticWidget{
		ID: "chrome:transport", Kind: "badge", Role: "status", Label: trName,
		Enabled: trEnabled, Focusable: trEnabled, Rect: Rect{X: rx, Y: 1, W: trW, H: 1},
		OnActivate: func() {
			if a.OnToggleTransport != nil {
				a.OnToggleTransport()
			}
		},
	})
	rx -= 1

	locLabel := strings.ToUpper(tr.Locale())
	locText := "[" + locLabel + "]"
	locW := len([]rune(locText))
	rx -= locW
	locSt := Style{FG: ColorCyan, BG: ColorCyanDim, Bold: true}
	if a.FocusedID == "chrome:locale" {
		locSt = Style{FG: ColorTextInverse, BG: ColorCyan, Bold: true}
	}
	a.Screen.DrawTextRaw(rx, 1, locW, locText, locSt)
	a.registerWidget(&SemanticWidget{
		ID: "chrome:locale", Kind: "button", Role: "button", Label: locLabel,
		Enabled: true, Focusable: true, Rect: Rect{X: rx, Y: 1, W: locW, H: 1},
		OnActivate: func() {
			if tr.Locale() == "en" {
				tr.SetLocale("de")
			} else {
				tr.SetLocale("en")
			}
		},
	})

	nx := 15
	maxNavX := rx - 1
	for i, item := range a.Runtime.VisibleNavigation() {
		lbl := tr.T(item.LabelKey)
		chip := fmt.Sprintf("%d %s", i+1, lbl)
		active := a.isNavActive(item.To)
		cw := len([]rune(chip)) + 2
		if nx+cw > maxNavX {
			break
		}
		st := Style{FG: ColorTextMuted, BG: ColorBgSurface}
		if active {
			st = Style{FG: ColorCyan, BG: ColorCyanDim, Bold: true}
		}
		id := "nav:" + item.To
		if a.FocusedID == id && a.ConfirmModal == nil && a.Runtime.OpenDialog == "" {
			st = Style{FG: ColorTextInverse, BG: ColorCyan, Bold: true}
		}
		a.Screen.DrawTextRaw(nx, 1, cw, " "+chip+" ", st)
		target := item.To
		a.registerWidget(&SemanticWidget{
			ID: id, Kind: "link", Role: "link", Label: lbl,
			Enabled: true, Focusable: true, Rect: Rect{X: nx, Y: 1, W: cw, H: 1},
			OnActivate: func() { _ = a.Runtime.Navigate(target) },
		})
		nx += cw + 1
	}
}

func (a *TUIApp) isNavActive(navTo string) bool {
	if a.Runtime.CurrentRoute == navTo {
		return true
	}
	if strings.HasPrefix(navTo, "/composer") && strings.HasPrefix(a.Runtime.CurrentRoute, "/composer") {
		return true
	}
	if strings.HasPrefix(a.Runtime.CurrentRoute, navTo+"/") {
		return true
	}
	return false
}

func (a *TUIApp) renderFooterBars(w, h int) {
	statusY := h - 2
	hintY := h - 1
	if statusY < 0 || hintY < 0 {
		return
	}

	if a.Runtime.ErrorBanner != "" {
		a.Screen.FillRect(Rect{X: 0, Y: statusY, W: w, H: 1}, ' ', Style{FG: ColorDanger, BG: ColorDangerBg})
		msg := " ✗ " + a.Runtime.ErrorBanner
		a.Screen.DrawText(0, statusY, w-1, msg, Style{FG: ColorDanger, BG: ColorDangerBg, Bold: true})
		a.registerWidget(&SemanticWidget{
			ID: "status:error", Kind: "callout", Role: "alert", Label: a.Runtime.ErrorBanner,
			Tone: "danger", Rect: Rect{X: 0, Y: statusY, W: w, H: 1},
		})
	} else if a.Runtime.Toast != nil {
		fg, bg, _ := ToneColors(a.Runtime.Toast.Tone)
		a.Screen.FillRect(Rect{X: 0, Y: statusY, W: w, H: 1}, ' ', Style{FG: fg, BG: bg})
		msg := " ✓ " + a.Runtime.Toast.Text
		a.Screen.DrawText(0, statusY, w-1, msg, Style{FG: fg, BG: bg, Bold: true})
		a.registerWidget(&SemanticWidget{
			ID: "status:toast", Kind: "callout", Role: "status", Label: a.Runtime.Toast.Text,
			Tone: a.Runtime.Toast.Tone, Rect: Rect{X: 0, Y: statusY, W: w, H: 1},
		})
	} else {
		a.Screen.FillRect(Rect{X: 0, Y: statusY, W: w, H: 1}, ' ', Style{FG: ColorTextDim, BG: ColorBgSurface})
		actor := "anonymous"
		if a.Runtime.Session != nil {
			actor = a.Runtime.Session.DisplayName
			if actor == "" {
				actor = a.Runtime.Session.Email
			}
		}
		info := fmt.Sprintf(" %s  ·  page: %s  ·  actor: %s", a.Runtime.CurrentRoute, a.Runtime.CurrentPageKey, actor)
		if a.Runtime.PageState != "" {
			info += "  ·  state: " + a.Runtime.PageState
		}
		a.Screen.DrawText(0, statusY, w-1, info, Style{FG: ColorTextDim, BG: ColorBgSurface})
	}

	a.Screen.FillRect(Rect{X: 0, Y: hintY, W: w, H: 1}, ' ', Style{FG: ColorTextMuted, BG: ColorBgCanvas})
	hint := " Tab Focus · Shift+Tab Prev · ↑↓ Move · Enter Open · Ctrl+J Judge · 1-4 Nav · Ctrl+L Lang · Esc Back · Ctrl+Q Quit"
	a.Screen.DrawText(0, hintY, w-1, hint, Style{FG: ColorTextDim, BG: ColorBgCanvas})
}

func (a *TUIApp) findComposerListItems() []map[string]any {
	page, ok := a.Runtime.Bundle.Pages["composer"]
	if !ok {
		return nil
	}
	for i, blk := range page.Blocks {
		if blk.Slot == "leftRail" && blk.Kind == "view" && blk.OperationID == "searchChangeSets" {
			return uiclient.ExtractItems(a.Runtime.ViewData[fmt.Sprintf("block_%d", i)])
		}
	}
	return nil
}

func slicesContains(list []string, v string) bool {
	return slices.Contains(list, v)
}
