//go:build windows

package win32kit

import (
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const panelClassName = "PortloomDarkPanel"

type decorRect struct {
	rc          RECT
	fillColor   uint32
	borderColor uint32
	borderWidth int
	radius      int32
}

type panelStyle struct {
	fillColor   uint32
	borderColor uint32
	borderWidth int
	radius      int32
	parentBg    uint32

	// Painter's-order GDI decorative cards, subcards, input frames, and dividers drawn directly on this surface.
	decors []decorRect

	// Optional self-drawn text (for single-HWND badges, callouts, and connectors).
	drawText  bool
	textFont  windows.Handle
	textColor uint32
	textFlags uint32
	padX      int32
	padY      int32

	// Optional custom dark scrollbar overlay drawn on right edge of scroll viewports.
	scrollTrack *scrollView
}

type labelStyle struct {
	fg uint32
	bg uint32
}

type buttonStyle struct {
	tone      string
	filled    bool
	active    bool
	disabled  bool
	leftAlign bool
	font      windows.Handle
	parentBg  uint32
}

type scrollView struct {
	viewport windows.Handle
	canvas   windows.Handle
	viewW    int
	viewH    int
	contentH int
	scrollY  int
}

func (w *AppWindow) S(px int) int {
	if w.dpi <= 0 {
		return px
	}
	return (px*w.dpi + 48) / 96
}

func (w *AppWindow) measureSingle(font windows.Handle, text string) (int, int) {
	return measureTextGDI(w.measureDC, font, text, 4096, true)
}

func (w *AppWindow) measureWrapped(font windows.Handle, text string, maxWidth int) int {
	_, h := measureTextGDI(w.measureDC, font, text, maxWidth, false)
	return h
}

func (w *AppWindow) buttonWidth(font windows.Handle, text string, minPx int) int {
	if font == 0 {
		font = w.fontBodyBold
	}
	tw, _ := w.measureSingle(font, text)
	return max(w.S(minPx), tw+w.S(26))
}

func globalPanelWndProc(hwnd windows.Handle, msg uint32, wParam, lParam uintptr) uintptr {
	if w := lookupAppWindow(hwnd); w != nil {
		return w.panelWndProc(hwnd, msg, wParam, lParam)
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
	return r
}

func (w *AppWindow) panelWndProc(hwnd windows.Handle, msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case WM_ERASEBKGND:
		return 1
	case WM_PAINT:
		var ps PAINTSTRUCT
		hdc, _, _ := procBeginPaint.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&ps)))
		rc := getClientRect(hwnd)
		st, ok := w.panels[hwnd]
		if !ok {
			st = panelStyle{fillColor: ColorBgSurface, borderColor: ColorBorder, borderWidth: 1, parentBg: ColorBgCanvas}
		}
		if st.radius > 0 {
			_, _, _ = procFillRect.Call(hdc, uintptr(unsafe.Pointer(&rc)), uintptr(w.solidBrush(st.parentBg)))
			fillRoundRect(windows.Handle(hdc), rc, st.radius, st.fillColor, st.borderColor, st.borderWidth)
		} else {
			_, _, _ = procFillRect.Call(hdc, uintptr(unsafe.Pointer(&rc)), uintptr(w.solidBrush(st.fillColor)))
			if st.borderWidth > 0 {
				pen := createPen(st.borderWidth, st.borderColor)
				oldPen, _, _ := procSelectObject.Call(hdc, uintptr(pen))
				oldBrush, _, _ := procSelectObject.Call(hdc, uintptr(w.hollowBrush))
				_, _, _ = procRectangle.Call(hdc, uintptr(rc.Left), uintptr(rc.Top), uintptr(rc.Right), uintptr(rc.Bottom))
				_, _, _ = procSelectObject.Call(hdc, oldBrush)
				_, _, _ = procSelectObject.Call(hdc, oldPen)
				_, _, _ = procDeleteObject.Call(uintptr(pen))
			}
		}

		// Paint all decorative cards, subcards, code-box frames, input borders, and dividers in back-to-front order.
		for _, d := range st.decors {
			if d.radius > 0 {
				fillRoundRect(windows.Handle(hdc), d.rc, d.radius, d.fillColor, d.borderColor, d.borderWidth)
			} else {
				_, _, _ = procFillRect.Call(hdc, uintptr(unsafe.Pointer(&d.rc)), uintptr(w.solidBrush(d.fillColor)))
				if d.borderWidth > 0 {
					pen := createPen(d.borderWidth, d.borderColor)
					oldPen, _, _ := procSelectObject.Call(hdc, uintptr(pen))
					oldBrush, _, _ := procSelectObject.Call(hdc, uintptr(w.hollowBrush))
					_, _, _ = procRectangle.Call(hdc, uintptr(d.rc.Left), uintptr(d.rc.Top), uintptr(d.rc.Right), uintptr(d.rc.Bottom))
					_, _, _ = procSelectObject.Call(hdc, oldBrush)
					_, _, _ = procSelectObject.Call(hdc, oldPen)
					_, _, _ = procDeleteObject.Call(uintptr(pen))
				}
			}
		}

		if st.drawText {
			trc := RECT{
				Left:   rc.Left + st.padX,
				Top:    rc.Top + st.padY,
				Right:  rc.Right - st.padX,
				Bottom: rc.Bottom - st.padY,
			}
			drawTextRect(windows.Handle(hdc), st.textFont, GetWindowText(hwnd), trc, st.textColor, st.textFlags)
		}
		if sv := st.scrollTrack; sv != nil && sv.contentH > sv.viewH && sv.viewH > 24 {
			barW := int32(w.S(5))
			trackRc := RECT{
				Left:   rc.Right - barW - int32(w.S(3)),
				Top:    int32(w.S(6)),
				Right:  rc.Right - int32(w.S(3)),
				Bottom: rc.Bottom - int32(w.S(6)),
			}
			trackH := max(int32(16), trackRc.Bottom-trackRc.Top)
			thumbH := max(int32(w.S(28)), int32(int64(trackH)*int64(sv.viewH)/int64(sv.contentH)))
			maxScroll := max(1, sv.contentH-sv.viewH)
			thumbTop := trackRc.Top + int32(int64(trackH-thumbH)*int64(sv.scrollY)/int64(maxScroll))
			thumbRc := RECT{Left: trackRc.Left, Top: thumbTop, Right: trackRc.Right, Bottom: thumbTop + thumbH}
			fillRoundRect(windows.Handle(hdc), thumbRc, 4, ColorBorderLight, ColorBorderLight, 0)
		}
		_, _, _ = procEndPaint.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&ps)))
		return 0
	case WM_COMMAND, WM_DRAWITEM, WM_CTLCOLORSTATIC, WM_CTLCOLOREDIT, WM_CTLCOLORBTN, WM_KEYDOWN, WM_MOUSEWHEEL:
		if w.hwnd != 0 {
			return w.rootWndProc(w.hwnd, msg, wParam, lParam)
		}
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
	return r
}

func (w *AppWindow) addRootPanel(x, y, width, height int, st panelStyle, meta *SemanticControl) windows.Handle {
	h := w.addPanel(w.hwnd, x, y, width, height, st, meta)
	w.rootChildren = append(w.rootChildren, h)
	return h
}

func (w *AppWindow) addPanel(parent windows.Handle, x, y, width, height int, st panelStyle, meta *SemanticControl) windows.Handle {
	if height < 1 {
		height = 1
	}
	if width < 1 {
		width = 1
	}
	hwnd := createWindow(0, panelClassName, "", WS_CHILD|WS_VISIBLE|WS_CLIPCHILDREN|WS_CLIPSIBLINGS, x, y, width, height, parent, w.registry.AllocID())
	w.panels[hwnd] = st
	if meta != nil {
		meta.HWND = hwnd
		w.registry.Register(meta)
	}
	return hwnd
}

// addDecor appends a painter's-order GDI card/box onto surface without creating an extra child HWND.
func (w *AppWindow) addDecor(surface windows.Handle, x, y, width, height int, fill, border uint32, borderW, radius int) int {
	st := w.panels[surface]
	idx := len(st.decors)
	st.decors = append(st.decors, decorRect{
		rc:          RECT{Left: int32(x), Top: int32(y), Right: int32(x + width), Bottom: int32(y + height)},
		fillColor:   fill,
		borderColor: border,
		borderWidth: borderW,
		radius:      int32(radius),
	})
	w.panels[surface] = st
	return idx
}

// finishDecor updates a decor card's height to wrap contentBottom + padBottom and returns the card's bottom Y.
func (w *AppWindow) finishDecor(surface windows.Handle, idx, x, y, width, contentBottom, padBottom int) int {
	bottom := max(y+w.S(32), contentBottom+padBottom)
	st := w.panels[surface]
	if idx >= 0 && idx < len(st.decors) {
		st.decors[idx].rc = RECT{Left: int32(x), Top: int32(y), Right: int32(x + width), Bottom: int32(bottom)}
		w.panels[surface] = st
	}
	return bottom
}

// addDivider draws a crisp 1px horizontal divider on surface with zero extra HWNDs.
func (w *AppWindow) addDivider(surface windows.Handle, x, y, width int) {
	w.addDecor(surface, x, y, width, 1, ColorBorder, ColorBorder, 0, 0)
}

// addScrollViewport creates a hardware-clipped viewport panel + flat scrollable inner canvas panel.
func (w *AppWindow) addScrollViewport(parent windows.Handle, x, y, vw, vh int, bg uint32) (*scrollView, windows.Handle) {
	sv := &scrollView{viewW: vw, viewH: vh, contentH: vh}
	vp := createWindow(0, panelClassName, "", WS_CHILD|WS_VISIBLE|WS_CLIPCHILDREN|WS_CLIPSIBLINGS, x, y, vw, vh, parent, w.registry.AllocID())
	if parent == w.hwnd {
		w.rootChildren = append(w.rootChildren, vp)
	}
	w.panels[vp] = panelStyle{fillColor: bg, borderWidth: 0, scrollTrack: sv}
	innerW := max(w.S(40), vw-w.S(10))
	canvas := createWindow(0, panelClassName, "", WS_CHILD|WS_VISIBLE|WS_CLIPCHILDREN|WS_CLIPSIBLINGS, 0, 0, innerW, vh, vp, w.registry.AllocID())
	w.panels[canvas] = panelStyle{fillColor: bg, borderWidth: 0}
	sv.viewport = vp
	sv.canvas = canvas
	w.scrollViews = append(w.scrollViews, sv)
	return sv, canvas
}

func (w *AppWindow) finishScrollViewport(sv *scrollView, contentBottom int) {
	if sv == nil {
		return
	}
	sv.contentH = max(sv.viewH, contentBottom)
	innerW := sv.viewW
	if sv.contentH > sv.viewH {
		innerW = max(w.S(40), sv.viewW-w.S(12))
	}
	moveWindow(sv.canvas, 0, -sv.scrollY, innerW, sv.contentH, true)
}

func (w *AppWindow) scrollByDelta(wheelDelta int) bool {
	if len(w.scrollViews) == 0 {
		return false
	}
	pt := getCursorPos()
	var target *scrollView
	for _, sv := range w.scrollViews {
		if sv.contentH <= sv.viewH {
			continue
		}
		rc := getWindowRect(sv.viewport)
		if pt.X >= rc.Left && pt.X <= rc.Right && pt.Y >= rc.Top && pt.Y <= rc.Bottom {
			target = sv
			break
		}
	}
	if target == nil {
		for _, sv := range w.scrollViews {
			if sv.contentH > sv.viewH {
				target = sv
				break
			}
		}
	}
	if target == nil {
		return false
	}
	step := w.S(56)
	next := target.scrollY - (wheelDelta*step)/120
	maxScroll := max(0, target.contentH-target.viewH)
	if next < 0 {
		next = 0
	}
	if next > maxScroll {
		next = maxScroll
	}
	if next == target.scrollY {
		return false
	}
	target.scrollY = next
	innerW := max(w.S(40), target.viewW-w.S(12))
	moveWindow(target.canvas, 0, -target.scrollY, innerW, target.contentH, true)
	w.flushPaint()
	return true
}

func (w *AppWindow) addSingleLineLabel(parent windows.Handle, x, y, width int, text string, font windows.Handle, fg, bg uint32, meta *SemanticControl) (windows.Handle, int) {
	_, th := w.measureSingle(font, text)
	h := max(w.S(18), th+w.S(2))
	hwnd := w.createStatic(parent, x, y, width, h, text, SS_LEFT|SS_NOPREFIX|SS_ENDELLIPSIS, font, fg, bg, meta)
	return hwnd, h
}

func (w *AppWindow) addWrappedLabel(parent windows.Handle, x, y, width int, text string, font windows.Handle, fg, bg uint32, meta *SemanticControl) (windows.Handle, int) {
	th := w.measureWrapped(font, text, width)
	h := max(w.S(18), th+w.S(3))
	hwnd := w.createStatic(parent, x, y, width, h, text, SS_LEFT|SS_NOPREFIX, font, fg, bg, meta)
	return hwnd, h
}

func (w *AppWindow) createStatic(parent windows.Handle, x, y, width, height int, text string, ssFlags uint32, font windows.Handle, fg, bg uint32, meta *SemanticControl) windows.Handle {
	if width < 4 {
		width = 4
	}
	id := w.registry.AllocID()
	hwnd := createWindow(0, "STATIC", text, WS_CHILD|WS_VISIBLE|WS_CLIPSIBLINGS|ssFlags, x, y, width, height, parent, id)
	if parent == w.hwnd {
		w.rootChildren = append(w.rootChildren, hwnd)
	}
	setFont(hwnd, font)
	w.labels[hwnd] = labelStyle{fg: fg, bg: bg}
	if meta == nil {
		meta = &SemanticControl{
			ControlID:      id,
			PageKey:        w.Runtime.CurrentPageKey,
			PageState:      w.Runtime.PageState,
			Kind:           "text",
			AriaRole:       "text",
			AccessibleName: text,
		}
	} else {
		meta.ControlID = id
		if meta.PageKey == "" {
			meta.PageKey = w.Runtime.CurrentPageKey
		}
		if meta.PageState == "" {
			meta.PageState = w.Runtime.PageState
		}
		if meta.AccessibleName == "" {
			meta.AccessibleName = text
		}
	}
	meta.HWND = hwnd
	w.registry.Register(meta)
	return hwnd
}

func (w *AppWindow) addBadge(parent windows.Handle, x, y int, text, tone, fieldName string, bgParent uint32) (windows.Handle, int, int) {
	fg, bg, border := ToneColors(tone)
	tw, th := w.measureSingle(w.fontSmallBold, text)
	bw := max(w.S(52), tw+w.S(22))
	bh := max(w.S(23), th+w.S(8))
	id := w.registry.AllocID()
	hwnd := createWindow(0, panelClassName, text, WS_CHILD|WS_VISIBLE|WS_CLIPSIBLINGS, x, y, bw, bh, parent, id)
	if parent == w.hwnd {
		w.rootChildren = append(w.rootChildren, hwnd)
	}
	w.panels[hwnd] = panelStyle{
		fillColor: bg, borderColor: border, borderWidth: 1, radius: int32(bh / 2), parentBg: bgParent,
		drawText: true, textFont: w.fontSmallBold, textColor: fg,
		textFlags: DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
		padX:      int32(w.S(6)), padY: 0,
	}
	w.registry.Register(&SemanticControl{
		HWND:           hwnd,
		ControlID:      id,
		PageKey:        w.Runtime.CurrentPageKey,
		PageState:      w.Runtime.PageState,
		Kind:           "badge",
		FieldName:      fieldName,
		AriaRole:       "status",
		AccessibleName: text,
		Tone:           tone,
	})
	return hwnd, bw, bh
}

func (w *AppWindow) addButton(parent windows.Handle, x, y, width, height int, text string, st buttonStyle, meta *SemanticControl, onClick func()) windows.Handle {
	id := w.registry.AllocID()
	style := uint32(WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_TABSTOP | BS_OWNERDRAW | BS_PUSHBUTTON)
	if st.disabled {
		style |= WS_DISABLED
	}
	if st.font == 0 {
		st.font = w.fontBodyBold
	}
	if st.parentBg == 0 {
		st.parentBg = ColorBgSurface
	}
	hwnd := createWindow(0, "BUTTON", text, style, x, y, width, height, parent, id)
	if parent == w.hwnd {
		w.rootChildren = append(w.rootChildren, hwnd)
	}
	setFont(hwnd, st.font)
	w.buttons[hwnd] = st
	if meta == nil {
		meta = &SemanticControl{}
	}
	meta.HWND = hwnd
	meta.ControlID = id
	meta.IsButton = true
	if meta.PageKey == "" {
		meta.PageKey = w.Runtime.CurrentPageKey
	}
	if meta.PageState == "" {
		meta.PageState = w.Runtime.PageState
	}
	if meta.AriaRole == "" {
		meta.AriaRole = "button"
	}
	if meta.AccessibleName == "" {
		meta.AccessibleName = text
	}
	if meta.Tone == "" {
		meta.Tone = st.tone
	}
	meta.OnClick = onClick
	w.registry.Register(meta)
	return hwnd
}

func (w *AppWindow) addEdit(surface windows.Handle, x, y, width, height int, initial string, password, multiline, invalid bool, opID, fieldName, label string) windows.Handle {
	borderColor := ColorBorderLight
	if invalid {
		borderColor = ColorDanger
	}
	// Paint the rounded input border directly on surface (zero extra wrapper HWND!).
	w.addDecor(surface, x, y, width, height, ColorBgInput, borderColor, 1, w.S(6))

	style := uint32(WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_TABSTOP | ES_LEFT)
	if multiline {
		style |= ES_MULTILINE | ES_AUTOVSCROLL
	} else {
		style |= ES_AUTOHSCROLL
	}
	if password {
		style |= ES_PASSWORD
	}
	padX := w.S(10)
	padY := w.S(7)
	if !multiline {
		_, th := w.measureSingle(w.fontBody, "Ay")
		padY = max(w.S(4), (height-th)/2)
	}
	id := w.registry.AllocID()
	edit := createWindow(0, "EDIT", initial, style, x+padX, y+padY, width-padX*2, height-padY*2, surface, id)
	setFont(edit, w.fontBody)
	w.registry.Register(&SemanticControl{
		HWND:           edit,
		ControlID:      id,
		PageKey:        w.Runtime.CurrentPageKey,
		PageState:      w.Runtime.PageState,
		Kind:           "input",
		OperationID:    opID,
		FieldName:      fieldName,
		AriaRole:       "textbox",
		AccessibleName: label,
		Invalid:        invalid,
		IsInput:        true,
	})
	return edit
}

func (w *AppWindow) drawOwnerButton(dis *DRAWITEMSTRUCT) {
	if dis == nil {
		return
	}
	st, ok := w.buttons[dis.HWNDItem]
	if !ok {
		st = buttonStyle{tone: "neutral", font: w.fontBodyBold, parentBg: ColorBgSurface}
	}
	fg, bg, border := ToneColors(st.tone)
	if !st.filled && !st.active {
		bg = ColorBgSubcard
		if st.tone == "neutral" {
			border = ColorBorderLight
		}
	}
	if st.filled {
		switch st.tone {
		case "primary":
			bg, border, fg = ColorPrimary, ColorPrimary, ColorTextInverse
		case "success":
			bg, border, fg = ColorSuccess, ColorSuccess, ColorTextInverse
		case "danger":
			bg, border, fg = ColorDangerBg, ColorDanger, ColorDanger
		}
	}
	if st.active {
		bg, border, fg = ColorCyanDim, ColorCyan, ColorCyan
	}
	if st.disabled || (dis.ItemState&0x0004) != 0 {
		bg, border, fg = ColorBgSurface, ColorBorder, ColorTextDim
	}

	_, _, _ = procFillRect.Call(uintptr(dis.HDC), uintptr(unsafe.Pointer(&dis.RcItem)), uintptr(w.solidBrush(st.parentBg)))
	bw := 1
	if st.active {
		bw = 2
	}
	fillRoundRect(dis.HDC, dis.RcItem, int32(w.S(7)), bg, border, bw)
	rc := dis.RcItem
	align := uint32(DT_CENTER)
	if st.leftAlign {
		align = DT_LEFT
		rc.Left += int32(w.S(12))
		rc.Right -= int32(w.S(10))
	} else {
		rc.Left += int32(w.S(8))
		rc.Right -= int32(w.S(8))
	}
	drawTextRect(dis.HDC, st.font, GetWindowText(dis.HWNDItem), rc, fg, align|DT_VCENTER|DT_SINGLELINE|DT_NOPREFIX|DT_END_ELLIPSIS)
}

func (w *AppWindow) addCallout(parent windows.Handle, x, y, width int, text, tone string, parentBg uint32) int {
	fg, bg, border := ToneColors(tone)
	padX := w.S(14)
	padY := w.S(10)
	th := w.measureWrapped(w.fontSmallBold, text, width-padX*2)
	h := max(w.S(38), th+padY*2)
	id := w.registry.AllocID()
	box := createWindow(0, panelClassName, text, WS_CHILD|WS_VISIBLE|WS_CLIPSIBLINGS, x, y, width, h, parent, id)
	if parent == w.hwnd {
		w.rootChildren = append(w.rootChildren, box)
	}
	w.panels[box] = panelStyle{
		fillColor: bg, borderColor: border, borderWidth: 1, radius: int32(w.S(8)), parentBg: parentBg,
		drawText: true, textFont: w.fontSmallBold, textColor: fg,
		textFlags: DT_LEFT | DT_WORDBREAK | DT_NOPREFIX,
		padX:      int32(padX), padY: int32(padY),
	}
	w.registry.Register(&SemanticControl{
		HWND: box, ControlID: id, PageKey: w.Runtime.CurrentPageKey, PageState: w.Runtime.PageState,
		Kind: "callout", AriaRole: "status", AccessibleName: text, Tone: tone,
	})
	return y + h
}

func (w *AppWindow) renderMarkdown(surface windows.Handle, x, y, width int, md string, bg uint32) int {
	curY := y
	lines := strings.Split(strings.ReplaceAll(md, "\r\n", "\n"), "\n")
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			curY += w.S(6)
			continue
		}
		clean := strings.ReplaceAll(line, "**", "")
		clean = strings.ReplaceAll(clean, "`", "")
		switch {
		case strings.HasPrefix(clean, "### "):
			txt := strings.TrimPrefix(clean, "### ")
			if curY > y {
				curY += w.S(6)
			}
			_, h := w.addWrappedLabel(surface, x, curY, width, txt, w.fontBodyBold, ColorCyan, bg, &SemanticControl{Kind: "markdown-heading", AriaRole: "heading", AccessibleName: txt})
			curY += h + w.S(4)
		case strings.HasPrefix(clean, "## "):
			txt := strings.TrimPrefix(clean, "## ")
			if curY > y {
				curY += w.S(8)
			}
			_, h := w.addWrappedLabel(surface, x, curY, width, txt, w.fontH2, ColorText, bg, &SemanticControl{Kind: "markdown-heading", AriaRole: "heading", AccessibleName: txt})
			curY += h + w.S(6)
		case strings.HasPrefix(clean, "> "):
			txt := strings.TrimPrefix(clean, "> ")
			padX, padY := w.S(14), w.S(10)
			th := w.measureWrapped(w.fontSmall, txt, width-padX*2)
			bh := th + padY*2
			w.addDecor(surface, x, curY, width, bh, ColorCyanDim, ColorCyan, 1, w.S(8))
			w.addWrappedLabel(surface, x+padX, curY+padY, width-padX*2, txt, w.fontSmall, ColorText, ColorCyanDim, &SemanticControl{Kind: "markdown", AriaRole: "text", AccessibleName: txt})
			curY += bh + w.S(8)
		case strings.HasPrefix(clean, "- "):
			txt := "•  " + strings.TrimPrefix(clean, "- ")
			indent := w.S(8)
			_, h := w.addWrappedLabel(surface, x+indent, curY, width-indent, txt, w.fontSmall, ColorTextMuted, bg, &SemanticControl{Kind: "markdown", AriaRole: "text", AccessibleName: txt})
			curY += h + w.S(5)
		default:
			_, h := w.addWrappedLabel(surface, x, curY, width, clean, w.fontSmall, ColorTextMuted, bg, &SemanticControl{Kind: "markdown", AriaRole: "text", AccessibleName: clean})
			curY += h + w.S(6)
		}
	}
	return curY
}
