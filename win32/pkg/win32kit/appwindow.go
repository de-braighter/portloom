//go:build windows

package win32kit

import (
	"fmt"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"portloom.dev/portloom-win32/pkg/uiclient"
)

const mainClassName = "PortloomWin32AppWindow"

var (
	classesOnce  sync.Once
	classesErr   error
	windowOwners sync.Map // root windows.Handle -> *AppWindow
	creatingWin  atomic.Pointer[AppWindow]
)

func ensureWindowClasses() error {
	classesOnce.Do(func() {
		bg := createSolidBrush(ColorBgCanvas)
		if err := registerClass(mainClassName, syscall.NewCallback(globalRootWndProc), bg); err != nil {
			classesErr = fmt.Errorf("register main class: %w", err)
			return
		}
		if err := registerClass(panelClassName, syscall.NewCallback(globalPanelWndProc), bg); err != nil {
			classesErr = fmt.Errorf("register panel class: %w", err)
		}
	})
	return classesErr
}

func lookupAppWindow(hwnd windows.Handle) *AppWindow {
	if hwnd != 0 {
		if v, ok := windowOwners.Load(hwnd); ok {
			return v.(*AppWindow)
		}
		root := GetRootHWND(hwnd)
		if root != 0 {
			if v, ok := windowOwners.Load(root); ok {
				return v.(*AppWindow)
			}
		}
	}
	return creatingWin.Load()
}

func globalRootWndProc(hwnd windows.Handle, msg uint32, wParam, lParam uintptr) uintptr {
	if w := lookupAppWindow(hwnd); w != nil {
		if w.hwnd == 0 {
			w.hwnd = hwnd
			windowOwners.Store(hwnd, w)
		}
		return w.rootWndProc(hwnd, msg, wParam, lParam)
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
	return r
}

// AppWindow hosts a Portloom AppRuntime on real native Win32 HWNDs (max depth <= 3).
type AppWindow struct {
	Runtime      *uiclient.AppRuntime
	hwnd         windows.Handle
	rootChildren []windows.Handle
	registry     *ControlRegistry
	measureDC    windows.Handle
	hollowBrush  windows.Handle
	dpi          int
	width        int
	height       int
	offscreen    bool
	rebuilding   bool
	needBuild    bool
	quitOnClose  bool

	panels       map[windows.Handle]panelStyle
	labels       map[windows.Handle]labelStyle
	buttons      map[windows.Handle]buttonStyle
	colorBrushes map[uint32]windows.Handle
	scrollViews  []*scrollView

	fontH1        windows.Handle
	fontH2        windows.Handle
	fontBody      windows.Handle
	fontBodyBold  windows.Handle
	fontSmall     windows.Handle
	fontSmallBold windows.Handle
	fontMono      windows.Handle

	formInputs        map[string]windows.Handle
	OnToggleTransport func() string
}

// NewAppWindow constructs a native Win32 AppWindow bound to rt.
func NewAppWindow(rt *uiclient.AppRuntime) *AppWindow {
	return &AppWindow{
		Runtime:      rt,
		registry:     NewControlRegistry(),
		width:        1380,
		height:       880,
		quitOnClose:  true,
		panels:       map[windows.Handle]panelStyle{},
		labels:       map[windows.Handle]labelStyle{},
		buttons:      map[windows.Handle]buttonStyle{},
		colorBrushes: map[uint32]windows.Handle{},
		formInputs:   map[string]windows.Handle{},
	}
}

// Registry returns the semantic HWND control registry.
func (w *AppWindow) Registry() *ControlRegistry {
	return w.registry
}

// HWND returns the top-level native Win32 window handle.
func (w *AppWindow) HWND() windows.Handle {
	return w.hwnd
}

// Create initializes Win32 classes, fonts, DWM dark titlebar, and the top-level HWND.
func (w *AppWindow) Create(title string, width, height int, offscreen bool) error {
	runtime.LockOSThread()
	enablePerMonitorDPI()
	initCommonControls()

	w.width = width
	w.height = height
	w.offscreen = offscreen
	if offscreen {
		w.quitOnClose = false
	}

	w.hollowBrush = getHollowBrush()
	memDC, _, _ := procCreateCompatibleDC.Call(0)
	w.measureDC = windows.Handle(memDC)

	if err := ensureWindowClasses(); err != nil {
		return err
	}

	exStyle := uint32(0)
	x, y := 80, 48
	showCmd := SW_SHOW
	if offscreen {
		exStyle = WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
		x, y = -3200, -3200
		showCmd = SW_SHOWNOACTIVATE
	}

	creatingWin.Store(w)
	w.hwnd = createWindow(exStyle, mainClassName, title, WS_OVERLAPPEDWINDOW|WS_CLIPCHILDREN, x, y, width, height, 0, 0)
	if w.hwnd != 0 {
		windowOwners.Store(w.hwnd, w)
	}
	creatingWin.Store(nil)

	if w.hwnd == 0 {
		return fmt.Errorf("CreateWindowExW failed for main window")
	}

	applyImmersiveDarkTitlebar(w.hwnd)
	w.dpi = getWindowDPI(w.hwnd)
	if w.dpi > 96 && !offscreen {
		moveWindow(w.hwnd, x, y, w.S(width), w.S(height), false)
	}
	w.initFonts()

	if w.Runtime.ConfirmHandler == nil && !offscreen {
		w.Runtime.ConfirmHandler = func(_, message string) bool {
			return messageBoxConfirm(w.hwnd, "Portloom", message)
		}
	}

	_, _, _ = procShowWindow.Call(uintptr(w.hwnd), uintptr(showCmd))
	_, _, _ = procUpdateWindow.Call(uintptr(w.hwnd))
	w.Rebuild()
	return nil
}

func (w *AppWindow) initFonts() {
	w.fontH1 = createFont("Segoe UI", w.S(21), FW_BOLD)
	w.fontH2 = createFont("Segoe UI", w.S(16), FW_BOLD)
	w.fontBody = createFont("Segoe UI", w.S(14), FW_NORMAL)
	w.fontBodyBold = createFont("Segoe UI", w.S(14), FW_SEMIBOLD)
	w.fontSmall = createFont("Segoe UI", w.S(12), FW_NORMAL)
	w.fontSmallBold = createFont("Segoe UI", w.S(12), FW_SEMIBOLD)
	w.fontMono = createFont("Consolas", w.S(12), FW_NORMAL)
}

func (w *AppWindow) solidBrush(color uint32) windows.Handle {
	if b, ok := w.colorBrushes[color]; ok && b != 0 {
		return b
	}
	b := createSolidBrush(color)
	w.colorBrushes[color] = b
	return b
}

// Destroy releases the top-level Win32 window and GDI objects.
func (w *AppWindow) Destroy() {
	if w.hwnd != 0 {
		old := w.hwnd
		_, _, _ = procDestroyWindow.Call(uintptr(old))
		windowOwners.Delete(old)
		w.hwnd = 0
	}
	if w.measureDC != 0 {
		_, _, _ = procDeleteDC.Call(uintptr(w.measureDC))
		w.measureDC = 0
	}
	for _, f := range []windows.Handle{w.fontH1, w.fontH2, w.fontBody, w.fontBodyBold, w.fontSmall, w.fontSmallBold, w.fontMono} {
		if f != 0 {
			_, _, _ = procDeleteObject.Call(uintptr(f))
		}
	}
	for _, b := range w.colorBrushes {
		if b != 0 {
			_, _, _ = procDeleteObject.Call(uintptr(b))
		}
	}
	w.colorBrushes = map[uint32]windows.Handle{}
}

// RunLoop executes the standard native Win32 GetMessageW/TranslateMessage/DispatchMessageW loop.
func (w *AppWindow) RunLoop() {
	var msg MSG
	for {
		r, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(r) <= 0 {
			break
		}
		if msg.Message == WM_KEYDOWN && w.tryHandleShortcut(msg.WParam, isCtrlDown()) {
			continue
		}
		_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

// PumpMessages drains all queued Win32 messages (including deferred WM_APP_REBUILD and WM_PAINT).
func (w *AppWindow) PumpMessages() {
	var msg MSG
	for pass := 0; pass < 3; pass++ {
		for i := 0; i < 512; i++ {
			r, _, _ := procPeekMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, PM_REMOVE)
			if r == 0 {
				break
			}
			_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
			_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
		}
		if w.needBuild {
			w.Rebuild()
			continue
		}
		break
	}
}

func (w *AppWindow) scheduleRebuild() {
	w.needBuild = true
	if w.hwnd != 0 {
		_, _, _ = procPostMessageW.Call(uintptr(w.hwnd), WM_APP_REBUILD, 0, 0)
	}
}

// DispatchShortcut sends a synthetic Ctrl+Key Win32 shortcut message directly to the root HWND.
func (w *AppWindow) DispatchShortcut(vk uintptr, withCtrl bool) {
	ctrlFlag := uintptr(0)
	if withCtrl {
		ctrlFlag = 1
	}
	_, _, _ = procSendMessageW.Call(uintptr(w.hwnd), WM_APP_SHORTCUT, vk, ctrlFlag)
	w.PumpMessages()
}

func (w *AppWindow) tryHandleShortcut(vk uintptr, ctrl bool) bool {
	if !ctrl {
		if vk == VK_ESCAPE && w.Runtime.OpenDialog != "" {
			w.Runtime.OpenDialog = ""
			w.scheduleRebuild()
			return true
		}
		if vk == VK_PRIOR {
			return w.scrollByDelta(360)
		}
		if vk == VK_NEXT {
			return w.scrollByDelta(-360)
		}
		return false
	}
	var chord string
	switch vk {
	case VK_J:
		chord = "Ctrl+J"
	case VK_RETURN:
		chord = "Ctrl+Enter"
	default:
		return false
	}
	triggered, _, _ := w.Runtime.TriggerShortcut(chord)
	if triggered {
		w.scheduleRebuild()
	}
	return triggered
}

func (w *AppWindow) rootWndProc(hwnd windows.Handle, msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case WM_ERASEBKGND:
		if w.hwnd == hwnd {
			rc := getClientRect(hwnd)
			_, _, _ = procFillRect.Call(wParam, uintptr(unsafe.Pointer(&rc)), uintptr(w.solidBrush(ColorBgCanvas)))
			return 1
		}
	case WM_PAINT:
		if w.hwnd == hwnd {
			var ps PAINTSTRUCT
			hdc, _, _ := procBeginPaint.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&ps)))
			rc := getClientRect(hwnd)
			_, _, _ = procFillRect.Call(hdc, uintptr(unsafe.Pointer(&rc)), uintptr(w.solidBrush(ColorBgCanvas)))
			_, _, _ = procEndPaint.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&ps)))
			return 0
		}
	case WM_SIZE:
		if w.hwnd == hwnd {
			rc := getClientRect(hwnd)
			if rc.Right > 120 && rc.Bottom > 120 {
				w.width = int(rc.Right)
				w.height = int(rc.Bottom)
				if !w.rebuilding {
					w.scheduleRebuild()
				}
			}
		}
		return 0
	case WM_MOUSEWHEEL:
		delta := int(signedHiWord(wParam))
		if w.scrollByDelta(delta) {
			return 0
		}
	case WM_APP_REBUILD:
		if w.needBuild {
			w.Rebuild()
		}
		return 0
	case WM_APP_SHORTCUT:
		w.tryHandleShortcut(wParam, lParam != 0)
		return 0
	case WM_KEYDOWN:
		if w.tryHandleShortcut(wParam, isCtrlDown()) {
			return 0
		}
	case WM_COMMAND:
		if hiWord(wParam) == BN_CLICKED {
			id := int(loWord(wParam))
			if ctrl, ok := w.registry.ByID(id); ok && ctrl.OnClick != nil && IsWindowEnabled(ctrl.HWND) {
				ctrl.OnClick()
				return 0
			}
		}
	case WM_DRAWITEM:
		if lParam != 0 {
			dis := (*DRAWITEMSTRUCT)(unsafe.Pointer(lParam))
			w.drawOwnerButton(dis)
			return 1
		}
	case WM_CTLCOLORSTATIC:
		hdc := windows.Handle(wParam)
		ctrl := windows.Handle(lParam)
		st, ok := w.labels[ctrl]
		if !ok {
			st = labelStyle{fg: ColorText, bg: ColorBgCanvas}
		}
		_, _, _ = procSetTextColor.Call(uintptr(hdc), uintptr(st.fg))
		_, _, _ = procSetBkColor.Call(uintptr(hdc), uintptr(st.bg))
		return uintptr(w.solidBrush(st.bg))
	case WM_CTLCOLOREDIT:
		hdc := windows.Handle(wParam)
		_, _, _ = procSetTextColor.Call(uintptr(hdc), uintptr(ColorText))
		_, _, _ = procSetBkColor.Call(uintptr(hdc), uintptr(ColorBgInput))
		return uintptr(w.solidBrush(ColorBgInput))
	case WM_CLOSE:
		_, _, _ = procDestroyWindow.Call(uintptr(hwnd))
		return 0
	case WM_DESTROY:
		if w.hwnd == hwnd && w.quitOnClose {
			_, _, _ = procPostQuitMessage.Call(0)
		}
		return 0
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
	return r
}

// Rebuild tears down direct root children and builds the flat native HWND tree (max depth <= 3).
func (w *AppWindow) Rebuild() {
	if w.hwnd == 0 || w.rebuilding {
		return
	}
	w.rebuilding = true
	w.needBuild = false
	defer func() { w.rebuilding = false }()

	for _, child := range w.rootChildren {
		if child != 0 {
			_, _, _ = procDestroyWindow.Call(uintptr(child))
		}
	}
	w.rootChildren = nil
	w.registry.Reset()
	w.panels = map[windows.Handle]panelStyle{}
	w.labels = map[windows.Handle]labelStyle{}
	w.buttons = map[windows.Handle]buttonStyle{}
	w.formInputs = map[string]windows.Handle{}
	w.scrollViews = nil

	rc := getClientRect(w.hwnd)
	cw, ch := int(rc.Right), int(rc.Bottom)
	if cw <= 0 {
		cw = w.width
	}
	if ch <= 0 {
		ch = w.height
	}

	page, ok := w.Runtime.CurrentPage()
	title := "Portloom — Native Win32"
	if ok && page.TitleKey != "" {
		title = fmt.Sprintf("Portloom — %s  [%s]", w.Runtime.Translator.T(page.TitleKey), w.Runtime.CurrentRoute)
	}
	SetWindowText(w.hwnd, title)

	if w.Runtime.AccessDenied {
		w.renderAccessDenied(cw, ch)
		w.flushPaint()
		return
	}
	if !ok {
		w.addWrappedLabel(w.hwnd, w.S(32), w.S(32), cw-w.S(64), w.Runtime.ErrorBanner, w.fontH2, ColorDanger, ColorBgCanvas, nil)
		w.flushPaint()
		return
	}

	switch page.EffectiveShell() {
	case "split-showcase":
		w.renderSplitShowcase(cw, ch, page)
	case "public-content":
		w.renderPublicContent(cw, ch, page)
	case "custom.studio-workbench":
		w.renderStudioWorkbench(cw, ch, page)
	default:
		w.renderAppWorkspace(cw, ch, page)
	}

	if w.Runtime.OpenDialog != "" {
		if dlg, exists := page.Dialogs[w.Runtime.OpenDialog]; exists {
			w.renderDialogOverlay(cw, ch, dlg)
		}
	}

	w.flushPaint()
}

// flushPaint invalidates the tree and updates each window sequentially from Go so the Win32 callback stack unwinds after every HWND.
func (w *AppWindow) flushPaint() {
	if w.hwnd == 0 {
		return
	}
	_, _, _ = procRedrawWindow.Call(uintptr(w.hwnd), 0, 0, RDW_INVALIDATE|RDW_ERASE|RDW_ALLCHILDREN)
	_, _, _ = procUpdateWindow.Call(uintptr(w.hwnd))
	for _, child := range w.rootChildren {
		if child != 0 {
			_, _, _ = procUpdateWindow.Call(uintptr(child))
		}
	}
	for _, sv := range w.scrollViews {
		if sv.viewport != 0 {
			_, _, _ = procUpdateWindow.Call(uintptr(sv.viewport))
		}
		if sv.canvas != 0 {
			_, _, _ = procUpdateWindow.Call(uintptr(sv.canvas))
		}
	}
	for _, ctrl := range w.registry.All() {
		if ctrl.HWND != 0 {
			_, _, _ = procUpdateWindow.Call(uintptr(ctrl.HWND))
		}
	}
}

func (w *AppWindow) renderAccessDenied(cw, ch int) {
	cardW := min(w.S(520), cw-w.S(48))
	pad := w.S(24)
	card := w.addRootPanel((cw-cardW)/2, max(w.S(40), ch/3), cardW, w.S(180), panelStyle{
		fillColor: ColorBgSurface, borderColor: ColorDanger, borderWidth: 1, radius: int32(w.S(12)), parentBg: ColorBgCanvas,
	}, &SemanticControl{Kind: "alert", AriaRole: "alert", AccessibleName: "Access denied"})

	cy := pad
	_, h1 := w.addWrappedLabel(card, pad, cy, cardW-pad*2, "Access denied (403)", w.fontH2, ColorDanger, ColorBgSurface, nil)
	cy += h1 + w.S(8)
	_, h2 := w.addWrappedLabel(card, pad, cy, cardW-pad*2, w.Runtime.ErrorBanner, w.fontBody, ColorTextMuted, ColorBgSurface, nil)
	cy += h2 + w.S(18)

	btnLbl := w.Runtime.Translator.T("nav.orders")
	bw := w.buttonWidth(w.fontBodyBold, btnLbl, 160)
	bh := w.S(34)
	w.addButton(card, pad, cy, bw, bh, btnLbl, buttonStyle{tone: "primary", filled: true, parentBg: ColorBgSurface}, nil, func() {
		_ = w.Runtime.Navigate("/orders")
		w.scheduleRebuild()
	})
	finalH := cy + bh + pad
	moveWindow(card, (cw-cardW)/2, max(w.S(32), (ch-finalH)/2), cardW, finalH, true)
}

// Shell 1: split-showcase (/login).
func (w *AppWindow) renderSplitShowcase(cw, ch int, page uiclient.PageDefinition) {
	leftW := cw * 52 / 100
	rightW := cw - leftW

	w.addRootPanel(leftW-1, 0, 1, ch, panelStyle{fillColor: ColorBorder}, nil)
	leftSV, showcase := w.addScrollViewport(w.hwnd, 0, 0, leftW-1, ch, ColorBgSurface)
	padL := w.S(40)
	innerL := leftW - 1 - padL*2 - w.S(12)

	curY := w.S(36)
	_, _, bh := w.addBadge(showcase, padL, curY, "PORTLOOM · NATIVE WIN32", "info", "brand", ColorBgSurface)
	curY += bh + w.S(20)

	for _, blk := range page.Blocks {
		if blk.Slot != "showcase" || !w.Runtime.BlockVisible(blk) {
			continue
		}
		if blk.Variant == "hero" {
			title := w.Runtime.Translator.T(blk.TitleKey)
			sub := w.Runtime.Translator.T(blk.SubtitleKey)
			_, h1 := w.addWrappedLabel(showcase, padL, curY, innerL, title, w.fontH1, ColorText, ColorBgSurface, &SemanticControl{Kind: "heading", AriaRole: "heading", AccessibleName: title})
			curY += h1 + w.S(8)
			_, h2 := w.addWrappedLabel(showcase, padL, curY, innerL, sub, w.fontBody, ColorCyan, ColorBgSurface, nil)
			curY += h2 + w.S(24)
		} else if blk.Variant == "prose" && blk.MarkdownRef != "" {
			curY = w.renderMarkdown(showcase, padL, curY, innerL, w.Runtime.Bundle.Markdown[blk.MarkdownRef], ColorBgSurface) + w.S(16)
		}
	}
	w.finishScrollViewport(leftSV, curY+w.S(28))

	topBarH := w.S(52)
	topRight := w.addRootPanel(leftW, 0, rightW, topBarH, panelStyle{fillColor: ColorBgCanvas}, nil)
	w.addLocaleToggle(topRight, rightW-w.S(112), w.S(14), ColorBgCanvas)
	if w.OnToggleTransport != nil {
		trLbl := "Mode: " + w.Runtime.Transport.Name()
		tw := w.buttonWidth(w.fontSmallBold, trLbl, 140)
		w.addButton(topRight, rightW-w.S(122)-tw, w.S(14), tw, w.S(28), trLbl, buttonStyle{
			tone: "info", font: w.fontSmallBold, parentBg: ColorBgCanvas,
		}, nil, func() {
			w.OnToggleTransport()
			w.scheduleRebuild()
		})
	}

	rightSV, rightCanvas := w.addScrollViewport(w.hwnd, leftW, topBarH, rightW, ch-topBarH, ColorBgCanvas)
	cardW := min(w.S(456), rightW-w.S(56))
	cardX := max(w.S(16), (rightW-w.S(12)-cardW)/2)
	cardPad := w.S(26)
	innerCardW := cardW - cardPad*2

	// Pre-estimate vertical centering offset when standard login fits comfortably.
	cardY := max(w.S(28), (ch-topBarH-w.S(420))/2)
	cardIdx := w.addDecor(rightCanvas, cardX, cardY, cardW, w.S(260), ColorBgSurface, ColorBorder, 1, w.S(12))

	y := cardY + cardPad
	if w.Runtime.ErrorBanner != "" {
		y = w.addCallout(rightCanvas, cardX+cardPad, y, innerCardW, w.Runtime.ErrorBanner, "danger", ColorBgSurface) + w.S(14)
	}
	for _, blk := range page.Blocks {
		if blk.Slot != "main" || !w.Runtime.BlockVisible(blk) {
			continue
		}
		switch blk.Kind {
		case "content":
			if blk.Variant == "callout" {
				txt := w.blockContentText(blk)
				y = w.addCallout(rightCanvas, cardX+cardPad, y, innerCardW, txt, blk.Tone, ColorBgSurface) + w.S(14)
			} else if blk.Variant == "links" {
				y += w.S(4)
				w.addDivider(rightCanvas, cardX+cardPad, y, innerCardW)
				y += w.S(14)
				for _, l := range blk.Links {
					target := l.To
					lbl := w.Runtime.Translator.T(l.LabelKey)
					w.addButton(rightCanvas, cardX+cardPad, y, innerCardW, w.S(34), lbl, buttonStyle{
						tone: "neutral", leftAlign: true, font: w.fontSmallBold, parentBg: ColorBgSurface,
					}, &SemanticControl{AriaRole: "link", AccessibleName: lbl}, func() {
						_ = w.Runtime.Navigate(target)
						w.scheduleRebuild()
					})
					y += w.S(40)
				}
			}
		case "act":
			y = w.renderInlineForm(rightCanvas, cardX+cardPad, y, innerCardW, blk, ColorBgSurface) + w.S(14)
		}
	}

	cardBottom := w.finishDecor(rightCanvas, cardIdx, cardX, cardY, cardW, y, w.S(12))
	w.finishScrollViewport(rightSV, cardBottom+w.S(28))
}

// Shell 2: public-content (/help) with flat canvas cards.
func (w *AppWindow) renderPublicContent(cw, ch int, page uiclient.PageDefinition) {
	topBarH := w.S(48)
	topBar := w.addRootPanel(0, 0, cw, topBarH, panelStyle{fillColor: ColorBgSurface}, nil)
	w.addDivider(topBar, 0, topBarH-1, cw)
	w.addSingleLineLabel(topBar, w.S(24), w.S(14), w.S(260), "PORTLOOM  ·  HELP & ARCHITECTURE", w.fontSmallBold, ColorCyan, ColorBgSurface, nil)
	w.addLocaleToggle(topBar, cw-w.S(112), w.S(10), ColorBgSurface)

	sv, canvas := w.addScrollViewport(w.hwnd, 0, topBarH, cw, ch-topBarH, ColorBgCanvas)
	availW := cw - w.S(12)
	colW := min(w.S(880), availW-w.S(64))
	colX := max(w.S(24), (availW-colW)/2)
	pad := w.S(22)

	curY := w.S(24)
	for _, blk := range page.Blocks {
		if !w.Runtime.BlockVisible(blk) {
			continue
		}
		switch blk.Kind {
		case "content":
			switch blk.Variant {
			case "hero":
				idx := w.addDecor(canvas, colX, curY, colW, w.S(90), ColorBgSurface, ColorCyan, 1, w.S(10))
				t := w.Runtime.Translator.T(blk.TitleKey)
				sub := w.Runtime.Translator.T(blk.SubtitleKey)
				hy := curY + w.S(18)
				_, h1 := w.addWrappedLabel(canvas, colX+pad, hy, colW-pad*2, t, w.fontH1, ColorText, ColorBgSurface, &SemanticControl{Kind: "heading", AriaRole: "heading", AccessibleName: t})
				hy += h1 + w.S(6)
				_, h2 := w.addWrappedLabel(canvas, colX+pad, hy, colW-pad*2, sub, w.fontBody, ColorCyan, ColorBgSurface, nil)
				hy += h2
				curY = w.finishDecor(canvas, idx, colX, curY, colW, hy, w.S(18)) + w.S(16)
			case "prose", "faq":
				md := w.Runtime.Bundle.Markdown[blk.MarkdownRef]
				idx := w.addDecor(canvas, colX, curY, colW, w.S(120), ColorBgSurface, ColorBorder, 1, w.S(10))
				endY := w.renderMarkdown(canvas, colX+pad, curY+w.S(16), colW-pad*2, md, ColorBgSurface)
				curY = w.finishDecor(canvas, idx, colX, curY, colW, endY, w.S(16)) + w.S(16)
			case "links":
				lx := colX
				btnH := w.S(34)
				for _, l := range blk.Links {
					target := l.To
					lbl := w.Runtime.Translator.T(l.LabelKey)
					bw := w.buttonWidth(w.fontBodyBold, lbl, 180)
					if lx+bw > colX+colW && lx > colX {
						lx = colX
						curY += btnH + w.S(8)
					}
					w.addButton(canvas, lx, curY, bw, btnH, lbl, buttonStyle{
						tone: "neutral", parentBg: ColorBgCanvas,
					}, &SemanticControl{AriaRole: "link", AccessibleName: lbl}, func() {
						_ = w.Runtime.Navigate(target)
						w.scheduleRebuild()
					})
					lx += bw + w.S(12)
				}
				curY += btnH + w.S(16)
			}
		case "act":
			if w.Runtime.Toast != nil {
				curY = w.addCallout(canvas, colX, curY, colW, w.Runtime.Toast.Text, w.Runtime.Toast.Tone, ColorBgCanvas) + w.S(12)
			}
			if w.Runtime.ErrorBanner != "" {
				curY = w.addCallout(canvas, colX, curY, colW, w.Runtime.ErrorBanner, "danger", ColorBgCanvas) + w.S(12)
			}
			idx := w.addDecor(canvas, colX, curY, colW, w.S(260), ColorBgSurface, ColorBorder, 1, w.S(10))
			formEnd := w.renderInlineForm(canvas, colX+pad, curY+w.S(18), colW-pad*2, blk, ColorBgSurface)
			curY = w.finishDecor(canvas, idx, colX, curY, colW, formEnd, w.S(18)) + w.S(16)
		}
	}
	w.finishScrollViewport(sv, curY+w.S(24))
}

// Shell 3: app-workspace (/orders, /orders/:id, /customers, /customers/:id).
func (w *AppWindow) renderAppWorkspace(cw, ch int, page uiclient.PageDefinition) {
	sideW := w.S(242)
	sidebar := w.addRootPanel(0, 0, sideW, ch, panelStyle{fillColor: ColorBgSurface}, nil)
	w.addDecor(sidebar, sideW-1, 0, 1, ch, ColorBorder, ColorBorder, 0, 0)

	sPad := w.S(16)
	sInner := sideW - 1 - sPad*2
	w.addSingleLineLabel(sidebar, sPad, w.S(18), sInner, "PORTLOOM", w.fontH2, ColorCyan, ColorBgSurface, nil)
	w.addSingleLineLabel(sidebar, sPad, w.S(42), sInner, "Native Win32 · Jacquard", w.fontSmall, ColorTextDim, ColorBgSurface, nil)
	w.addDivider(sidebar, sPad, w.S(68), sInner)

	footH := w.S(148)
	footTop := max(w.S(280), ch-footH)
	w.addDivider(sidebar, sPad, footTop, sInner)

	navY := w.S(82)
	for _, item := range w.Runtime.VisibleNavigation() {
		if navY+w.S(38) > footTop-w.S(8) {
			break
		}
		target := item.To
		lbl := w.Runtime.Translator.T(item.LabelKey)
		baseTarget := strings.TrimSuffix(target, "/panel-chips")
		active := w.Runtime.CurrentRoute == target || (baseTarget != "" && strings.HasPrefix(w.Runtime.CurrentRoute, baseTarget))
		w.addButton(sidebar, sPad, navY, sInner, w.S(36), lbl, buttonStyle{
			tone: "neutral", active: active, leftAlign: true, parentBg: ColorBgSurface,
		}, &SemanticControl{Kind: "nav", AriaRole: "link", AccessibleName: lbl}, func() {
			_ = w.Runtime.Navigate(target)
			w.scheduleRebuild()
		})
		navY += w.S(44)
	}

	fy := footTop + w.S(12)
	if w.Runtime.Session != nil {
		_, h1 := w.addSingleLineLabel(sidebar, sPad, fy, sInner, w.Runtime.Session.DisplayName, w.fontSmallBold, ColorText, ColorBgSurface, nil)
		fy += h1 + w.S(2)
		_, h2 := w.addSingleLineLabel(sidebar, sPad, fy, sInner, strings.Join(w.Runtime.Session.Roles, ", "), w.fontSmall, ColorTextDim, ColorBgSurface, nil)
		fy += h2 + w.S(8)
	}
	w.addButton(sidebar, sPad, fy, sInner, w.S(28), "Transport: "+w.Runtime.Transport.Name(), buttonStyle{
		tone: "info", leftAlign: true, font: w.fontSmallBold, parentBg: ColorBgSurface,
	}, nil, func() {
		if w.OnToggleTransport != nil {
			w.OnToggleTransport()
			w.scheduleRebuild()
		}
	})
	fy += w.S(36)
	langW := w.S(92)
	w.addLocaleToggleWithWidth(sidebar, sPad, fy, langW, ColorBgSurface)
	w.addButton(sidebar, sPad+langW+w.S(8), fy, sInner-langW-w.S(8), w.S(28), "Sign out", buttonStyle{
		tone: "danger", font: w.fontSmallBold, parentBg: ColorBgSurface,
	}, nil, func() {
		w.Runtime.ClearSession()
		w.scheduleRebuild()
	})

	hdrH := w.S(64)
	hdr := w.addRootPanel(sideW, 0, cw-sideW, hdrH, panelStyle{fillColor: ColorBgCanvas}, nil)
	w.addDivider(hdr, w.S(24), hdrH-1, cw-sideW-w.S(48))

	hdrRightX := cw - sideW - w.S(24)
	for _, blk := range page.Blocks {
		if blk.Slot != "header" || !w.Runtime.BlockVisible(blk) {
			continue
		}
		if blk.Kind == "act" && blk.Variant == "modal" {
			lbl := w.Runtime.Translator.T(blk.SubmitLabelKey)
			disp := "+ " + lbl
			bw := w.buttonWidth(w.fontBodyBold, disp, 148)
			hdrRightX -= bw
			w.addButton(hdr, hdrRightX, w.S(15), bw, w.S(34), disp, buttonStyle{
				tone: "primary", filled: true, parentBg: ColorBgCanvas,
			}, &SemanticControl{
				Kind: "button", OperationID: blk.OperationID, AriaRole: "button", AccessibleName: lbl, Tone: "primary",
			}, func() {
				w.Runtime.OpenDialog = "create"
				w.scheduleRebuild()
			})
			hdrRightX -= w.S(12)
		}
	}

	pageTitle := w.Runtime.Translator.T(page.TitleKey)
	w.addSingleLineLabel(hdr, w.S(24), w.S(17), max(w.S(120), hdrRightX-w.S(36)), pageTitle, w.fontH1, ColorText, ColorBgCanvas, &SemanticControl{
		Kind: "heading", AriaRole: "heading", AccessibleName: pageTitle,
	})

	wsSV, canvas := w.addScrollViewport(w.hwnd, sideW, hdrH, cw-sideW, ch-hdrH, ColorBgCanvas)
	mainX := w.S(24)
	mainW := (cw - sideW - w.S(12)) - mainX*2
	curY := w.S(18)

	if w.Runtime.Toast != nil {
		curY = w.addCallout(canvas, mainX, curY, mainW, w.Runtime.Toast.Text, w.Runtime.Toast.Tone, ColorBgCanvas) + w.S(12)
	}
	if w.Runtime.ErrorBanner != "" {
		curY = w.addCallout(canvas, mainX, curY, mainW, w.Runtime.ErrorBanner, "danger", ColorBgCanvas) + w.S(12)
	}

	for _, blk := range page.Blocks {
		if blk.Slot == "header" && blk.Variant == "flow-bar" && w.Runtime.BlockVisible(blk) {
			curY = w.renderFlowBar(canvas, mainX, curY, mainW, blk, ColorBgCanvas) + w.S(16)
		}
	}

	for i, blk := range page.Blocks {
		if blk.Slot != "main" || !w.Runtime.BlockVisible(blk) {
			continue
		}
		if blk.Kind == "view" {
			switch blk.Variant {
			case "table":
				raw := w.Runtime.ViewData[fmt.Sprintf("block_%d", i)]
				if raw == nil {
					raw = w.Runtime.PageData["items"]
				}
				curY = w.renderTableView(canvas, mainX, curY, mainW, blk, raw) + w.S(20)
			case "detail":
				curY = w.renderDetailView(canvas, mainX, curY, mainW, blk, w.Runtime.PageData["item"]) + w.S(20)
			}
		}
	}
	w.finishScrollViewport(wsSV, curY+w.S(20))
}

// Shell 4: custom.studio-workbench (/composer/:id) with flat 2-3 level HWNDs across all 4 zones + footer.
func (w *AppWindow) renderStudioWorkbench(cw, ch int, page uiclient.PageDefinition) {
	pad := w.S(12)
	topbarH := w.S(62)
	footerH := w.S(96)
	leftW := w.S(244)
	rightW := w.S(304)
	midX := pad + leftW + pad
	midW := max(w.S(340), cw-midX-rightW-pad*2)
	bodyY := pad + topbarH + pad
	bodyH := max(w.S(240), ch-bodyY-footerH-pad*2)

	// 1. Topbar zone.
	topbarW := cw - pad*2
	topbar := w.addRootPanel(pad, pad, topbarW, topbarH, panelStyle{
		fillColor: ColorBgSurface, borderColor: ColorBorder, borderWidth: 1, radius: int32(w.S(10)), parentBg: ColorBgCanvas,
	}, nil)

	backLbl := "← " + w.Runtime.Translator.T("nav.orders")
	backW := w.buttonWidth(w.fontSmallBold, backLbl, 96)
	w.addButton(topbar, w.S(12), w.S(15), backW, w.S(32), backLbl, buttonStyle{
		tone: "neutral", font: w.fontSmallBold, parentBg: ColorBgSurface,
	}, nil, func() {
		_ = w.Runtime.Navigate("/orders")
		w.scheduleRebuild()
	})

	flowLeftX := topbarW - w.S(12)
	var blockedHint string
	for _, blk := range page.Blocks {
		if blk.Slot == "topbar" && blk.Kind == "act" && blk.Variant == "flow-bar" && w.Runtime.BlockVisible(blk) {
			flowLeftX, blockedHint = w.renderTopbarFlowBar(topbar, topbarW-w.S(12), w.S(15), blk)
		}
	}

	ctxX := w.S(12) + backW + w.S(14)
	ctxW := max(w.S(120), flowLeftX-ctxX-w.S(14))
	for _, blk := range page.Blocks {
		if blk.Slot == "topbar" && blk.Kind == "content" && blk.Variant == "callout" && w.Runtime.BlockVisible(blk) {
			txt := w.blockContentText(blk)
			if blockedHint != "" {
				w.addSingleLineLabel(topbar, ctxX, w.S(12), ctxW, txt, w.fontMono, ColorCyan, ColorBgSurface, nil)
				w.addSingleLineLabel(topbar, ctxX, w.S(33), ctxW, "Gate guard: "+blockedHint, w.fontSmall, ColorWarning, ColorBgSurface, nil)
			} else {
				w.addSingleLineLabel(topbar, ctxX, w.S(21), ctxW, txt, w.fontMono, ColorCyan, ColorBgSurface, nil)
			}
		}
	}

	// 2. Left Rail zone.
	left := w.addRootPanel(pad, bodyY, leftW, bodyH, panelStyle{
		fillColor: ColorBgSurface, borderColor: ColorBorder, borderWidth: 1, radius: int32(w.S(10)), parentBg: ColorBgCanvas,
	}, nil)
	lPad := w.S(12)
	pullAreaH := w.S(54)
	w.addDivider(left, lPad, bodyH-pullAreaH, leftW-lPad*2)

	ly := w.S(14)
	for i, blk := range page.Blocks {
		if blk.Slot != "leftRail" || !w.Runtime.BlockVisible(blk) {
			continue
		}
		if blk.Kind == "view" && blk.Variant == "list" {
			title := w.Runtime.Translator.T(blk.TitleKey)
			_, th := w.addSingleLineLabel(left, lPad, ly, leftW-lPad*2, title, w.fontSmallBold, ColorTextMuted, ColorBgSurface, nil)
			ly += th + w.S(10)

			listSV, listCanvas := w.addScrollViewport(left, lPad, ly, leftW-lPad*2, max(w.S(80), bodyH-pullAreaH-ly-w.S(6)), ColorBgSurface)
			itemW := leftW - lPad*2 - w.S(12)
			iy := 0
			items := uiclient.ExtractItems(w.Runtime.ViewData[fmt.Sprintf("block_%d", i)])
			selectedID := w.Runtime.CurrentParams["id"]
			for _, item := range items {
				id := uiclient.FormatScalar(item["id"])
				st := uiclient.FormatScalar(item["status"])
				sub := uiclient.FormatScalar(item["subtitle"])
				active := id == selectedID
				lbl := fmt.Sprintf("%s  [%s]", id, st)
				targetID := id
				btnH := w.S(34)
				w.addButton(listCanvas, 0, iy, itemW, btnH, lbl, buttonStyle{
					tone: w.statusTone(blk.Schema, "status", st), active: active, leftAlign: true,
					font: w.fontSmallBold, parentBg: ColorBgSurface,
				}, &SemanticControl{Kind: "list-item", AriaRole: "option", AccessibleName: id}, func() {
					_ = w.Runtime.Navigate("/composer/" + targetID)
					w.scheduleRebuild()
				})
				iy += btnH + w.S(2)
				if sub != "" {
					_, sh := w.addSingleLineLabel(listCanvas, w.S(6), iy, itemW-w.S(8), sub, w.fontSmall, ColorTextDim, ColorBgSurface, nil)
					iy += sh + w.S(8)
				} else {
					iy += w.S(6)
				}
			}
			w.finishScrollViewport(listSV, iy)
		} else if blk.Kind == "act" && blk.Variant == "button" {
			lbl := w.Runtime.Translator.T(blk.SubmitLabelKey)
			b := blk
			w.addButton(left, lPad, bodyH-pullAreaH+w.S(11), leftW-lPad*2, w.S(32), lbl, buttonStyle{
				tone: b.Tone, font: w.fontSmallBold, parentBg: ColorBgSurface,
			}, &SemanticControl{
				Kind: "button", OperationID: b.OperationID, AriaRole: "button", AccessibleName: lbl,
			}, func() {
				_, _ = w.Runtime.ExecuteAction(b.OperationID, w.Runtime.CurrentParams, nil, b.OnSuccess, b.ConfirmKey)
				w.scheduleRebuild()
			})
		}
	}

	// 3. Center Main Stage zone inside direct root ScrollViewport.
	mainSV, mainCanvas := w.addScrollViewport(w.hwnd, midX, bodyY, midW, bodyH, ColorBgCanvas)
	mainInnerW := midW - w.S(12)
	my := 0
	if w.Runtime.Toast != nil {
		my = w.addCallout(mainCanvas, 0, my, mainInnerW, w.Runtime.Toast.Text, w.Runtime.Toast.Tone, ColorBgCanvas) + w.S(12)
	}
	if w.Runtime.ErrorBanner != "" {
		my = w.addCallout(mainCanvas, 0, my, mainInnerW, w.Runtime.ErrorBanner, "danger", ColorBgCanvas) + w.S(12)
	}
	for _, blk := range page.Blocks {
		if blk.Slot == "main" && blk.Kind == "custom" && w.Runtime.BlockVisible(blk) {
			my = w.renderComposerCustomBlock(mainCanvas, 0, my, mainInnerW, blk)
		}
	}
	w.finishScrollViewport(mainSV, my)

	// 4. Right Gate Inspector zone (direct root frame + flat canvas).
	rightX := midX + midW + pad
	rightOuter := w.addRootPanel(rightX, bodyY, rightW, bodyH, panelStyle{
		fillColor: ColorBgSurface, borderColor: ColorBorder, borderWidth: 1, radius: int32(w.S(10)), parentBg: ColorBgCanvas,
	}, nil)
	rPad := w.S(12)
	rightSV, right := w.addScrollViewport(rightOuter, rPad, rPad, rightW-rPad*2, bodyH-rPad*2, ColorBgSurface)
	rInnerW := rightW - rPad*2 - w.S(12)
	ry := w.S(2)

	for _, blk := range page.Blocks {
		if blk.Slot != "rightGate" || !w.Runtime.BlockVisible(blk) {
			continue
		}
		if blk.Kind == "view" && blk.Variant == "list" {
			title := w.Runtime.Translator.T(blk.TitleKey)
			_, th := w.addSingleLineLabel(right, 0, ry, rInnerW, title, w.fontSmallBold, ColorTextMuted, ColorBgSurface, nil)
			ry += th + w.S(8)
			raw, _ := uiclient.ResolveDataPath(blk.DataFrom, w.Runtime.Scope(nil))
			for _, chk := range uiclient.ExtractItems(raw) {
				verdict := uiclient.FormatScalar(chk["verdict"])
				label := uiclient.FormatScalar(chk["label"])
				detail := uiclient.FormatScalar(chk["detail"])
				tone := w.statusTone(blk.Schema, "verdict", verdict)

				boxIdx := w.addDecor(right, 0, ry, rInnerW, w.S(64), ColorBgSubcard, ColorBorder, 1, w.S(7))
				bPad := w.S(10)
				tw, _ := w.measureSingle(w.fontSmallBold, verdict)
				badgeEstW := max(w.S(52), tw+w.S(22))
				_, bw, _ := w.addBadge(right, rInnerW-bPad-badgeEstW, ry+w.S(8), verdict, tone, "verdict", ColorBgSubcard)
				lblW := max(w.S(60), rInnerW-bPad*2-bw-w.S(8))
				_, lh := w.addWrappedLabel(right, bPad, ry+w.S(8), lblW, label, w.fontSmallBold, ColorText, ColorBgSubcard, nil)
				dy := ry + w.S(8) + max(lh, w.S(22)) + w.S(4)
				_, dh := w.addWrappedLabel(right, bPad, dy, rInnerW-bPad*2, detail, w.fontSmall, ColorTextMuted, ColorBgSubcard, nil)
				ry = w.finishDecor(right, boxIdx, 0, ry, rInnerW, dy+dh, w.S(8)) + w.S(8)
			}
			ry += w.S(6)
		} else if blk.Kind == "view" && blk.Variant == "detail" {
			raw, _ := uiclient.ResolveDataPath(blk.DataFrom, w.Runtime.Scope(nil))
			rec, _ := raw.(map[string]any)
			w.addDivider(right, 0, ry, rInnerW)
			ry += w.S(10)
			for _, sec := range blk.Sections {
				title := w.Runtime.Translator.T(sec.TitleKey)
				_, th := w.addSingleLineLabel(right, 0, ry, rInnerW, title, w.fontSmallBold, ColorCyan, ColorBgSurface, nil)
				ry += th + w.S(8)
				for _, fn := range sec.Fields {
					hint := w.Runtime.Bundle.EffectiveFieldHint(blk.Schema, fn, blk.Fields)
					lbl := w.Runtime.Translator.T(hint.LabelKey)
					if lbl == "" {
						lbl = fn
					}
					val := uiclient.FormatScalar(rec[fn])
					_, kh := w.addSingleLineLabel(right, 0, ry, rInnerW, lbl, w.fontSmall, ColorTextDim, ColorBgSurface, nil)
					ry += kh + w.S(2)
					_, vh := w.addWrappedLabel(right, 0, ry, rInnerW, val, w.fontMono, ColorText, ColorBgSurface, nil)
					ry += vh + w.S(10)
				}
			}
		}
	}
	w.finishScrollViewport(rightSV, ry+w.S(6))

	// 5. Bottom Footer zone (promotion-lineage-bar directly on w.hwnd).
	footY := ch - footerH - pad
	for _, blk := range page.Blocks {
		if blk.Slot == "footer" && blk.Kind == "custom" && w.Runtime.BlockVisible(blk) {
			w.renderComposerCustomBlock(w.hwnd, pad, footY, cw-pad*2, blk)
		}
	}
}

func (w *AppWindow) renderTopbarFlowBar(parent windows.Handle, rightEdgeX, y int, blk uiclient.Block) (leftX int, firstBlocked string) {
	allowed, blocked := w.Runtime.ActiveFlows(blk)
	order := []string{"revertChangeSet", "promoteChangeSet", "judgeChangeSet"}
	curRight := rightEdgeX
	for _, opID := range order {
		ux := blk.FlowUx[opID]
		isAllowed := slices.Contains(allowed, opID)
		reason := blocked[opID]
		if !isAllowed && reason != "" {
			firstBlocked = reason
		}
		lbl := w.Runtime.Translator.T(ux.LabelKey)
		if ux.Shortcut != "" {
			lbl += " [" + strings.ReplaceAll(ux.Shortcut, "Mod+", "Ctrl+") + "]"
		}
		bw := w.buttonWidth(w.fontSmallBold, lbl, 96)
		curRight -= bw
		op := opID
		confirmKey := ux.ConfirmKey
		w.addButton(parent, curRight, y, bw, w.S(32), lbl, buttonStyle{
			tone: ux.Tone, filled: opID == "promoteChangeSet" && isAllowed, disabled: !isAllowed,
			font: w.fontSmallBold, parentBg: ColorBgSurface,
		}, &SemanticControl{
			Kind: "button", Slot: "topbar", OperationID: opID, AriaRole: "button",
			AccessibleName: w.Runtime.Translator.T(ux.LabelKey), Tone: ux.Tone, BlockedReason: reason,
		}, func() {
			_, _ = w.Runtime.ExecuteAction(op, w.Runtime.CurrentParams, nil, blk.OnSuccess, confirmKey)
			w.scheduleRebuild()
		})
		curRight -= w.S(8)
	}
	return curRight + w.S(8), firstBlocked
}

func (w *AppWindow) renderFlowBar(surface windows.Handle, x, y, width int, blk uiclient.Block, bg uint32) int {
	allowed, blocked := w.Runtime.ActiveFlows(blk)
	var ops []string
	for _, op := range allowed {
		if !slices.Contains(ops, op) {
			ops = append(ops, op)
		}
	}
	for op := range blocked {
		if !slices.Contains(ops, op) {
			ops = append(ops, op)
		}
	}
	if len(ops) == 0 {
		_, h := w.addSingleLineLabel(surface, x, y+w.S(4), width, "Terminal state — no outgoing actions.", w.fontSmall, ColorTextDim, bg, nil)
		return y + h + w.S(8)
	}
	bx := x
	curY := y
	btnH := w.S(34)
	var reasons []string
	for _, opID := range ops {
		ux := blk.FlowUx[opID]
		lbl := w.Runtime.Translator.T(ux.LabelKey)
		if lbl == "" {
			lbl = opID
		}
		bw := w.buttonWidth(w.fontBodyBold, lbl, 148)
		if bx+bw > x+width && bx > x {
			bx = x
			curY += btnH + w.S(8)
		}
		isAllowed := slices.Contains(allowed, opID)
		reason := blocked[opID]
		if !isAllowed && reason != "" {
			reasons = append(reasons, lbl+": "+reason)
		}
		op := opID
		confirmKey := ux.ConfirmKey
		w.addButton(surface, bx, curY, bw, btnH, lbl, buttonStyle{
			tone: ux.Tone, filled: isAllowed && (ux.Tone == "primary" || ux.Tone == "success"),
			disabled: !isAllowed, parentBg: bg,
		}, &SemanticControl{
			Kind: "button", Slot: "header", OperationID: opID, AriaRole: "button",
			AccessibleName: lbl, Tone: ux.Tone, BlockedReason: reason,
		}, func() {
			_, _ = w.Runtime.ExecuteAction(op, w.Runtime.CurrentParams, nil, blk.OnSuccess, confirmKey)
			w.scheduleRebuild()
		})
		bx += bw + w.S(10)
	}
	bottom := curY + btnH
	if len(reasons) > 0 {
		_, rh := w.addWrappedLabel(surface, x, bottom+w.S(6), width, strings.Join(reasons, "  ·  "), w.fontSmall, ColorWarning, bg, nil)
		bottom += w.S(6) + rh
	}
	return bottom
}

func (w *AppWindow) renderTableView(surface windows.Handle, x, y, width int, blk uiclient.Block, raw any) int {
	curY := y
	if blk.TitleKey != "" {
		_, th := w.addSingleLineLabel(surface, x, curY, width, w.Runtime.Translator.T(blk.TitleKey), w.fontH2, ColorText, ColorBgCanvas, nil)
		curY += th + w.S(10)
	}

	if slices.Contains(blk.QuickFilters, "status") {
		fx := x
		pillH := w.S(28)
		for _, opt := range []string{"", "DRAFT", "SUBMITTED", "UNDER_REVIEW", "APPROVED", "CANCELLED"} {
			lbl := opt
			if lbl == "" {
				lbl = "ALL"
			}
			pw := w.buttonWidth(w.fontSmallBold, lbl, 78)
			if fx+pw > x+width && fx > x {
				fx = x
				curY += pillH + w.S(6)
			}
			active := fmt.Sprint(w.Runtime.ActiveFilters["status"]) == opt
			if opt == "" && w.Runtime.ActiveFilters["status"] == nil {
				active = true
			}
			val := opt
			w.addButton(surface, fx, curY, pw, pillH, lbl, buttonStyle{
				tone: "neutral", active: active, font: w.fontSmallBold, parentBg: ColorBgCanvas,
			}, nil, func() {
				_ = w.Runtime.SetQuickFilter("status", val)
				w.scheduleRebuild()
			})
			fx += pw + w.S(8)
		}
		curY += pillH + w.S(12)
	}

	items := uiclient.ExtractItems(raw)
	cardIdx := w.addDecor(surface, x, curY, width, w.S(120), ColorBgSurface, ColorBorder, 1, w.S(10))

	cols := blk.Columns
	if len(cols) == 0 {
		cols = []string{"id"}
	}
	hasAction := blk.OnSelect != nil && blk.OnSelect.Navigate != nil
	actionW := 0
	if hasAction {
		actionW = w.buttonWidth(w.fontSmallBold, "Open →", 88) + w.S(16)
	}
	padX := w.S(16)
	usableW := max(w.S(160), width-padX*2-actionW)
	colX, colWidths := computeColumnLayout(cols, usableW, x+padX, w.S(12))

	hy := curY + w.S(10)
	var hdrH int
	for ci, col := range cols {
		hint := w.Runtime.Bundle.EffectiveFieldHint(blk.Schema, col, blk.Fields)
		lbl := w.Runtime.Translator.T(hint.LabelKey)
		if lbl == "" {
			lbl = col
		}
		_, h := w.addSingleLineLabel(surface, colX[ci], hy, colWidths[ci], strings.ToUpper(lbl), w.fontSmallBold, ColorTextDim, ColorBgSurface, nil)
		hdrH = max(hdrH, h)
	}
	ry := hy + hdrH + w.S(8)

	if len(items) == 0 {
		w.addDivider(surface, x+padX, ry, width-padX*2)
		ry += w.S(12)
		_, eh := w.addSingleLineLabel(surface, x+padX, ry, width-padX*2, "No records found.", w.fontSmall, ColorTextMuted, ColorBgSurface, nil)
		return w.finishDecor(surface, cardIdx, x, curY, width, ry+eh, w.S(14))
	}

	rowH := w.S(44)
	for _, item := range items {
		w.addDivider(surface, x+padX, ry, width-padX*2)
		for ci, col := range cols {
			hint := w.Runtime.Bundle.EffectiveFieldHint(blk.Schema, col, blk.Fields)
			val := w.formatField(item, col, hint)
			if hint.Widget == "badge" {
				tone := w.statusTone(blk.Schema, col, uiclient.FormatScalar(item[col]))
				w.addBadge(surface, colX[ci], ry+w.S(10), val, tone, col, ColorBgSurface)
			} else {
				color := ColorText
				font := w.fontSmall
				if col == "id" || col == "customerNumber" {
					color = ColorCyan
					font = w.fontMono
				}
				w.addSingleLineLabel(surface, colX[ci], ry+w.S(13), colWidths[ci], val, font, color, ColorBgSurface, nil)
			}
		}
		if hasAction {
			rec := item
			nav := blk.OnSelect
			bw := actionW - w.S(16)
			w.addButton(surface, x+width-padX-bw, ry+w.S(8), bw, w.S(28), "Open →", buttonStyle{
				tone: "primary", font: w.fontSmallBold, parentBg: ColorBgSurface,
			}, &SemanticControl{
				Kind: "button", AriaRole: "button", AccessibleName: "Open " + uiclient.FormatScalar(rec["id"]),
			}, func() {
				_ = w.Runtime.ApplyReaction(nav, rec)
				w.scheduleRebuild()
			})
		}
		ry += rowH
	}
	return w.finishDecor(surface, cardIdx, x, curY, width, ry, w.S(8))
}

func computeColumnLayout(cols []string, usableW, startX, gap int) ([]int, []int) {
	weights := make([]int, len(cols))
	totalWeight := 0
	for i, c := range cols {
		wt := 20
		switch c {
		case "id":
			wt = 30
		case "customerId", "name":
			wt = 34
		case "amount", "autoApproveLimit":
			wt = 18
		case "status", "blocked", "customerNumber":
			wt = 18
		}
		weights[i] = wt
		totalWeight += wt
	}
	avail := max(len(cols)*32, usableW-gap*max(0, len(cols)-1))
	xs := make([]int, len(cols))
	ws := make([]int, len(cols))
	curX := startX
	for i, wt := range weights {
		cw := avail * wt / max(1, totalWeight)
		if i == len(cols)-1 {
			cw = max(32, startX+usableW-curX)
		}
		xs[i] = curX
		ws[i] = cw
		curX += cw + gap
	}
	return xs, ws
}

func (w *AppWindow) renderDetailView(surface windows.Handle, x, y, width int, blk uiclient.Block, raw any) int {
	rec, _ := raw.(map[string]any)
	if rec == nil {
		return y
	}
	curY := y
	pad := w.S(18)

	for _, sec := range blk.Sections {
		cardIdx := w.addDecor(surface, x, curY, width, w.S(120), ColorBgSurface, ColorBorder, 1, w.S(10))

		sy := curY + w.S(14)
		_, th := w.addSingleLineLabel(surface, x+pad, sy, width-pad*2, w.Runtime.Translator.T(sec.TitleKey), w.fontH2, ColorText, ColorBgSurface, nil)
		sy += th + w.S(8)
		w.addDivider(surface, x+pad, sy, width-pad*2)
		sy += w.S(12)

		cols := max(1, sec.Columns)
		colGap := w.S(16)
		cellW := (width - pad*2 - colGap*(cols-1)) / cols

		rowTop := sy
		rowMaxBottom := sy
		for i, fn := range sec.Fields {
			hint := w.Runtime.Bundle.EffectiveFieldHint(blk.Schema, fn, blk.Fields)
			colIdx := i % cols
			if i > 0 && colIdx == 0 {
				rowTop = rowMaxBottom + w.S(14)
				rowMaxBottom = rowTop
			}
			fx := x + pad + colIdx*(cellW+colGap)
			lbl := w.Runtime.Translator.T(hint.LabelKey)
			if lbl == "" {
				lbl = fn
			}
			_, lh := w.addSingleLineLabel(surface, fx, rowTop, cellW, strings.ToUpper(lbl), w.fontSmallBold, ColorTextDim, ColorBgSurface, nil)
			vy := rowTop + lh + w.S(5)

			switch hint.Widget {
			case "badge":
				rawVal := uiclient.FormatScalar(rec[fn])
				tone := w.statusTone(blk.Schema, fn, rawVal)
				_, _, bh := w.addBadge(surface, fx, vy, rawVal, tone, fn, ColorBgSurface)
				rowMaxBottom = max(rowMaxBottom, vy+bh)
			case "sub-table":
				subW := width - pad*2
				subBottom := w.renderSubTable(surface, x+pad, vy, subW, uiclient.ExtractItems(rec[fn]))
				rowMaxBottom = max(rowMaxBottom, subBottom)
			default:
				val := w.formatField(rec, fn, hint)
				_, vh := w.addWrappedLabel(surface, fx, vy, cellW, val, w.fontBody, ColorText, ColorBgSurface, nil)
				rowMaxBottom = max(rowMaxBottom, vy+vh)
			}
		}
		curY = w.finishDecor(surface, cardIdx, x, curY, width, rowMaxBottom, pad) + w.S(16)
	}
	return curY
}

func (w *AppWindow) renderSubTable(surface windows.Handle, x, y, width int, lines []map[string]any) int {
	subIdx := w.addDecor(surface, x, y, width, w.S(80), ColorBgSubcard, ColorBorder, 1, w.S(8))
	pad := w.S(12)
	colPosW := w.S(70)
	colQtyW := w.S(90)
	colProdW := max(w.S(120), width-pad*2-colPosW-colQtyW-w.S(24))

	sy := y + w.S(8)
	_, hh := w.addSingleLineLabel(surface, x+pad, sy, colPosW, "POS", w.fontSmallBold, ColorTextDim, ColorBgSubcard, nil)
	w.addSingleLineLabel(surface, x+pad+colPosW+w.S(12), sy, colProdW, "PRODUCT ID", w.fontSmallBold, ColorTextDim, ColorBgSubcard, nil)
	w.addSingleLineLabel(surface, x+pad+colPosW+colProdW+w.S(24), sy, colQtyW, "QUANTITY", w.fontSmallBold, ColorTextDim, ColorBgSubcard, nil)
	sy += hh + w.S(6)

	for _, ln := range lines {
		w.addDivider(surface, x+pad, sy, width-pad*2)
		sy += w.S(7)
		_, rh := w.addSingleLineLabel(surface, x+pad, sy, colPosW, "#"+uiclient.FormatScalar(ln["position"]), w.fontMono, ColorCyan, ColorBgSubcard, nil)
		w.addSingleLineLabel(surface, x+pad+colPosW+w.S(12), sy, colProdW, uiclient.FormatScalar(ln["productId"]), w.fontMono, ColorText, ColorBgSubcard, nil)
		w.addSingleLineLabel(surface, x+pad+colPosW+colProdW+w.S(24), sy, colQtyW, uiclient.FormatScalar(ln["quantity"]), w.fontBodyBold, ColorText, ColorBgSubcard, nil)
		sy += rh + w.S(7)
	}
	return w.finishDecor(surface, subIdx, x, y, width, sy, w.S(6))
}

func (w *AppWindow) renderInlineForm(surface windows.Handle, x, y, width int, blk uiclient.Block, bg uint32) int {
	curY := y
	if blk.TitleKey != "" {
		t := w.Runtime.Translator.T(blk.TitleKey)
		_, th := w.addWrappedLabel(surface, x, curY, width, t, w.fontH2, ColorText, bg, &SemanticControl{Kind: "heading", AriaRole: "heading", AccessibleName: t})
		curY += th + w.S(12)
	}
	spec, ok := w.Runtime.Bundle.Operations[blk.OperationID]
	if !ok || spec.RequestSchema == nil {
		return curY
	}
	schema := w.Runtime.Bundle.ResolveSchema(spec.RequestSchema)
	schemaName := strings.TrimPrefix(spec.RequestSchema.Ref, "#/components/schemas/")
	if schemaName == "" && blk.OperationID == "loginWithPassword" {
		schemaName = "LoginRequestDto"
	} else if schemaName == "" && blk.OperationID == "verifyMfaCode" {
		schemaName = "VerifyMfaRequestDto"
	} else if schemaName == "" && blk.OperationID == "createOrderDraft" {
		schemaName = "CreateOrderDto"
	}

	fields := sortedPropKeys(schema)
	for _, fn := range fields {
		hint := w.Runtime.Bundle.EffectiveFieldHint(schemaName, fn, blk.Fields)
		if hint.Hidden || hint.Widget == "sub-table" {
			continue
		}
		lbl := w.Runtime.Translator.T(hint.LabelKey)
		if lbl == "" {
			lbl = fn
		}
		errs := w.Runtime.FieldErrors[fn]
		invalid := len(errs) > 0
		_, lh := w.addSingleLineLabel(surface, x, curY, width, lbl, w.fontSmallBold, ColorTextMuted, bg, nil)
		curY += lh + w.S(4)

		boxH := w.S(36)
		multiline := hint.Widget == "textarea"
		if multiline {
			boxH = w.S(68)
		}
		initial := ""
		if blk.OperationID == "createOrderDraft" && fn == "customerId" {
			initial = uiclient.DemoCustAcme
		} else if blk.OperationID == "createOrderDraft" && fn == "amount" {
			initial = "1490.00"
		}
		edit := w.addEdit(surface, x, curY, width, boxH, initial, hint.Widget == "password", multiline, invalid, blk.OperationID, fn, lbl)
		w.formInputs[blk.OperationID+":"+fn] = edit
		curY += boxH + w.S(4)

		if invalid {
			_, eh := w.addWrappedLabel(surface, x, curY, width, strings.Join(errs, " "), w.fontSmall, ColorDanger, bg, nil)
			curY += eh + w.S(8)
		} else if hint.PlaceholderKey != "" {
			ph := w.Runtime.Translator.T(hint.PlaceholderKey)
			_, phH := w.addSingleLineLabel(surface, x, curY, width, ph, w.fontSmall, ColorTextDim, bg, nil)
			curY += phH + w.S(8)
		} else {
			curY += w.S(8)
		}
	}

	submitLbl := w.Runtime.Translator.T(blk.SubmitLabelKey)
	if submitLbl == "" {
		submitLbl = blk.OperationID
	}
	opID := blk.OperationID
	onSuccess := blk.OnSuccess
	confirmKey := blk.ConfirmKey
	fieldList := append([]string(nil), fields...)
	bw := min(width, w.buttonWidth(w.fontBodyBold, submitLbl, 180))
	btnH := w.S(36)
	w.addButton(surface, x, curY+w.S(2), bw, btnH, submitLbl, buttonStyle{
		tone: "primary", filled: true, parentBg: bg,
	}, &SemanticControl{
		Kind: "button", OperationID: opID, AriaRole: "button", AccessibleName: submitLbl, Tone: "primary",
	}, func() {
		body := map[string]any{}
		for _, fn := range fieldList {
			if h, ok := w.formInputs[opID+":"+fn]; ok {
				body[fn] = GetWindowText(h)
			}
		}
		if opID == "createOrderDraft" {
			if body["currency"] == nil || body["currency"] == "" {
				body["currency"] = "EUR"
			}
			body["lines"] = []any{
				map[string]any{"position": 1, "productId": uiclient.DemoProdValve, "quantity": 2},
			}
		}
		_, _ = w.Runtime.ExecuteAction(opID, w.Runtime.CurrentParams, body, onSuccess, confirmKey)
		w.scheduleRebuild()
	})
	return curY + btnH + w.S(4)
}

func (w *AppWindow) renderDialogOverlay(cw, ch int, dlg uiclient.DialogDefinition) {
	sideW := w.S(242)
	if cw < w.S(640) {
		sideW = 0
	}
	areaW := cw - sideW
	backdrop := w.addRootPanel(sideW, 0, areaW, ch, panelStyle{fillColor: ColorBgCanvas}, &SemanticControl{
		Kind: "dialog", AriaRole: "dialog", AccessibleName: w.Runtime.Translator.T(dlg.TitleKey),
	})
	bringWindowToTop(backdrop)

	dw := min(w.S(500), areaW-w.S(48))
	dx := (areaW - dw) / 2
	dy := max(w.S(32), (ch-w.S(340))/2)
	pad := w.S(22)
	cardIdx := w.addDecor(backdrop, dx, dy, dw, w.S(320), ColorBgSurface, ColorCyan, 2, w.S(12))

	y := dy + w.S(18)
	closeW := w.S(38)
	_, th := w.addWrappedLabel(backdrop, dx+pad, y+w.S(2), dw-pad*2-closeW-w.S(10), w.Runtime.Translator.T(dlg.TitleKey), w.fontH2, ColorText, ColorBgSurface, nil)
	w.addButton(backdrop, dx+dw-pad-closeW, y, closeW, w.S(28), "✕", buttonStyle{
		tone: "neutral", font: w.fontSmallBold, parentBg: ColorBgSurface,
	}, nil, func() {
		w.Runtime.OpenDialog = ""
		w.scheduleRebuild()
	})
	y += max(th, w.S(28)) + w.S(10)
	w.addDivider(backdrop, dx+pad, y, dw-pad*2)
	y += w.S(14)

	if w.Runtime.ErrorBanner != "" {
		y = w.addCallout(backdrop, dx+pad, y, dw-pad*2, w.Runtime.ErrorBanner, "danger", ColorBgSurface) + w.S(12)
	}
	for _, blk := range dlg.Blocks {
		if blk.Kind == "act" {
			y = w.renderInlineForm(backdrop, dx+pad, y, dw-pad*2, blk, ColorBgSurface)
		}
	}
	w.finishDecor(backdrop, cardIdx, dx, dy, dw, y, pad)
}

func (w *AppWindow) addLocaleToggle(parent windows.Handle, x, y int, parentBg uint32) {
	w.addLocaleToggleWithWidth(parent, x, y, w.S(92), parentBg)
}

func (w *AppWindow) addLocaleToggleWithWidth(parent windows.Handle, x, y, width int, parentBg uint32) {
	next := "DE"
	if w.Runtime.Translator.Locale() == "de" {
		next = "EN"
	}
	w.addButton(parent, x, y, width, w.S(28), "Lang: "+next, buttonStyle{
		tone: "neutral", font: w.fontSmallBold, parentBg: parentBg,
	}, &SemanticControl{
		Kind: "button", AriaRole: "button", AccessibleName: "Switch language",
	}, func() {
		if w.Runtime.Translator.Locale() == "en" {
			w.Runtime.Translator.SetLocale("de")
		} else {
			w.Runtime.Translator.SetLocale("en")
		}
		w.scheduleRebuild()
	})
}

func (w *AppWindow) blockContentText(blk uiclient.Block) string {
	if blk.TextKey != "" {
		return w.Runtime.Translator.T(blk.TextKey)
	}
	if blk.TextTemplate != "" {
		return uiclient.InterpolateTemplate(blk.TextTemplate, w.Runtime.Scope(w.Runtime.PageData["item"]))
	}
	return ""
}

func (w *AppWindow) formatField(rec map[string]any, field string, hint uiclient.FieldHint) string {
	if hint.Widget == "lookup" && hint.Lookup != nil && hint.Lookup.Schema == "CustomerDto" {
		return w.Runtime.CustomerLabel(uiclient.FormatScalar(rec[field]))
	}
	if hint.Widget == "currency" && hint.CurrencyField != "" {
		return uiclient.FormatCurrency(rec[field], uiclient.FormatScalar(rec[hint.CurrencyField]))
	}
	return uiclient.FormatScalar(rec[field])
}

func (w *AppWindow) statusTone(schemaName, field, val string) string {
	if s, ok := w.Runtime.Bundle.UI.Schemas[schemaName]; ok {
		if fh, ok := s.Fields[field]; ok {
			if tone, ok := fh.Tones[val]; ok {
				return tone
			}
		}
	}
	return "neutral"
}

func sortedPropKeys(schema *uiclient.OpenAPISchema) []string {
	if schema == nil {
		return nil
	}
	keys := make([]string, 0, len(schema.Properties))
	for k := range schema.Properties {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}
