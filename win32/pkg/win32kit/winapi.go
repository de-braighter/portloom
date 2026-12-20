//go:build windows

package win32kit

import (
	"image"
	"image/color"
	"image/png"
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	comctl32 = windows.NewLazySystemDLL("comctl32.dll")
	dwmapi   = windows.NewLazySystemDLL("dwmapi.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procRegisterClassExW              = user32.NewProc("RegisterClassExW")
	procCreateWindowExW               = user32.NewProc("CreateWindowExW")
	procDefWindowProcW                = user32.NewProc("DefWindowProcW")
	procDestroyWindow                 = user32.NewProc("DestroyWindow")
	procShowWindow                    = user32.NewProc("ShowWindow")
	procUpdateWindow                  = user32.NewProc("UpdateWindow")
	procMoveWindow                    = user32.NewProc("MoveWindow")
	procSetWindowPos                  = user32.NewProc("SetWindowPos")
	procGetClientRect                 = user32.NewProc("GetClientRect")
	procGetWindowRect                 = user32.NewProc("GetWindowRect")
	procGetCursorPos                  = user32.NewProc("GetCursorPos")
	procInvalidateRect                = user32.NewProc("InvalidateRect")
	procRedrawWindow                  = user32.NewProc("RedrawWindow")
	procGetMessageW                   = user32.NewProc("GetMessageW")
	procPeekMessageW                  = user32.NewProc("PeekMessageW")
	procTranslateMessage              = user32.NewProc("TranslateMessage")
	procDispatchMessageW              = user32.NewProc("DispatchMessageW")
	procPostMessageW                  = user32.NewProc("PostMessageW")
	procSendMessageW                  = user32.NewProc("SendMessageW")
	procPostQuitMessage               = user32.NewProc("PostQuitMessage")
	procBeginPaint                    = user32.NewProc("BeginPaint")
	procEndPaint                      = user32.NewProc("EndPaint")
	procFillRect                      = user32.NewProc("FillRect")
	procDrawTextW                     = user32.NewProc("DrawTextW")
	procSetWindowTextW                = user32.NewProc("SetWindowTextW")
	procGetWindowTextW                = user32.NewProc("GetWindowTextW")
	procGetWindowTextLengthW          = user32.NewProc("GetWindowTextLengthW")
	procEnableWindow                  = user32.NewProc("EnableWindow")
	procIsWindowVisible               = user32.NewProc("IsWindowVisible")
	procIsWindowEnabled               = user32.NewProc("IsWindowEnabled")
	procGetParent                     = user32.NewProc("GetParent")
	procGetAncestor                   = user32.NewProc("GetAncestor")
	procGetKeyState                   = user32.NewProc("GetKeyState")
	procLoadCursorW                   = user32.NewProc("LoadCursorW")
	procMessageBoxW                   = user32.NewProc("MessageBoxW")
	procGetDpiForWindow               = user32.NewProc("GetDpiForWindow")
	procSetProcessDpiAwarenessContext = user32.NewProc("SetProcessDpiAwarenessContext")
	procPrintWindow                   = user32.NewProc("PrintWindow")
	procGetDC                         = user32.NewProc("GetDC")
	procReleaseDC                     = user32.NewProc("ReleaseDC")

	procCreateSolidBrush   = gdi32.NewProc("CreateSolidBrush")
	procCreatePen          = gdi32.NewProc("CreatePen")
	procCreateFontW        = gdi32.NewProc("CreateFontW")
	procSelectObject       = gdi32.NewProc("SelectObject")
	procDeleteObject       = gdi32.NewProc("DeleteObject")
	procGetStockObject     = gdi32.NewProc("GetStockObject")
	procSetBkMode          = gdi32.NewProc("SetBkMode")
	procSetBkColor         = gdi32.NewProc("SetBkColor")
	procSetTextColor       = gdi32.NewProc("SetTextColor")
	procRoundRect          = gdi32.NewProc("RoundRect")
	procRectangle          = gdi32.NewProc("Rectangle")
	procCreateCompatibleDC = gdi32.NewProc("CreateCompatibleDC")
	procDeleteDC           = gdi32.NewProc("DeleteDC")
	procCreateDIBSection   = gdi32.NewProc("CreateDIBSection")
	procBitBlt             = gdi32.NewProc("BitBlt")

	procInitCommonControlsEx = comctl32.NewProc("InitCommonControlsEx")
	procDwmSetWindowAttr     = dwmapi.NewProc("DwmSetWindowAttribute")
	procGetModuleHandleW     = kernel32.NewProc("GetModuleHandleW")
)

// Win32 Constants.
const (
	WS_OVERLAPPEDWINDOW = 0x00CF0000
	WS_CHILD            = 0x40000000
	WS_VISIBLE          = 0x10000000
	WS_CLIPSIBLINGS     = 0x04000000
	WS_CLIPCHILDREN     = 0x02000000
	WS_VSCROLL          = 0x00200000
	WS_TABSTOP          = 0x00010000
	WS_DISABLED         = 0x08000000
	WS_BORDER           = 0x00800000

	WS_EX_TOOLWINDOW = 0x00000080
	WS_EX_NOACTIVATE = 0x08000000

	BS_PUSHBUTTON = 0x00000000
	BS_OWNERDRAW  = 0x0000000B

	ES_LEFT        = 0x0000
	ES_MULTILINE   = 0x0004
	ES_AUTOHSCROLL = 0x0080
	ES_AUTOVSCROLL = 0x0040
	ES_PASSWORD    = 0x0020

	SS_LEFT        = 0x0000
	SS_NOPREFIX    = 0x0080
	SS_ENDELLIPSIS = 0x4000

	SW_HIDE           = 0
	SW_SHOW           = 5
	SW_SHOWNOACTIVATE = 4

	HWND_TOP       = 0
	SWP_NOSIZE     = 0x0001
	SWP_NOMOVE     = 0x0002
	SWP_SHOWWINDOW = 0x0040

	WM_DESTROY        = 0x0002
	WM_SIZE           = 0x0005
	WM_PAINT          = 0x000F
	WM_CLOSE          = 0x0010
	WM_ERASEBKGND     = 0x0014
	WM_DRAWITEM       = 0x002B
	WM_SETFONT        = 0x0030
	WM_SETTEXT        = 0x000C
	WM_KEYDOWN        = 0x0100
	WM_COMMAND        = 0x0111
	WM_VSCROLL        = 0x0115
	WM_CTLCOLOREDIT   = 0x0133
	WM_CTLCOLORBTN    = 0x0135
	WM_CTLCOLORSTATIC = 0x0138
	WM_MOUSEWHEEL     = 0x020A
	WM_LBUTTONDOWN    = 0x0201
	WM_APP            = 0x8000
	WM_APP_REBUILD    = WM_APP + 101
	WM_APP_SHORTCUT   = WM_APP + 102

	BM_CLICK   = 0x00F5
	BN_CLICKED = 0
	PM_REMOVE  = 0x0001
	GA_ROOT    = 2

	VK_RETURN  = 0x0D
	VK_CONTROL = 0x11
	VK_ESCAPE  = 0x1B
	VK_PRIOR   = 0x21
	VK_NEXT    = 0x22
	VK_J       = 0x4A

	TRANSPARENT  = 1
	HOLLOW_BRUSH = 5
	PS_SOLID     = 0
	SRCCOPY              = 0x00CC0020
	PW_RENDERFULLCONTENT = 0x00000002

	RDW_INVALIDATE  = 0x0001
	RDW_ERASE       = 0x0004
	RDW_ALLCHILDREN = 0x0080
	RDW_UPDATENOW   = 0x0100
	RDW_FRAME       = 0x0400

	DT_LEFT         = 0x0000
	DT_CENTER       = 0x0001
	DT_RIGHT        = 0x0002
	DT_VCENTER      = 0x0004
	DT_WORDBREAK    = 0x0010
	DT_SINGLELINE   = 0x0020
	DT_CALCRECT     = 0x0400
	DT_NOPREFIX     = 0x0800
	DT_END_ELLIPSIS = 0x8000

	FW_NORMAL   = 400
	FW_MEDIUM   = 500
	FW_SEMIBOLD = 600
	FW_BOLD     = 700

	DEFAULT_CHARSET   = 1
	CLEARTYPE_QUALITY = 5

	IDC_ARROW = 32512

	MB_YESNO       = 0x00000004
	MB_ICONWARNING = 0x00000030
	IDYES          = 6

	ICC_STANDARD_CLASSES = 0x00004000

	DWMWA_USE_IMMERSIVE_DARK_MODE = 20
	DWMWA_BORDER_COLOR            = 34
	DWMWA_CAPTION_COLOR           = 35
	DWMWA_TEXT_COLOR              = 36
)

type WNDCLASSEXW struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     windows.Handle
	HIcon         windows.Handle
	HCursor       windows.Handle
	HbrBackground windows.Handle
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       windows.Handle
}

type POINT struct {
	X, Y int32
}

type RECT struct {
	Left, Top, Right, Bottom int32
}

type MSG struct {
	HWND    windows.Handle
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      POINT
}

type PAINTSTRUCT struct {
	HDC         windows.Handle
	FErase      int32
	RcPaint     RECT
	FRestore    int32
	FIncUpdate  int32
	RgbReserved [32]byte
}

type DRAWITEMSTRUCT struct {
	CtlType    uint32
	CtlID      uint32
	ItemID     uint32
	ItemAction uint32
	ItemState  uint32
	HWNDItem   windows.Handle
	HDC        windows.Handle
	RcItem     RECT
	ItemData   uintptr
}

type INITCOMMONCONTROLSEX struct {
	DwSize uint32
	DwICC  uint32
}

type BITMAPINFOHEADER struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

type BITMAPINFO struct {
	BmiHeader BITMAPINFOHEADER
	BmiColors [1]uint32
}

func enablePerMonitorDPI() {
	if procSetProcessDpiAwarenessContext.Find() == nil {
		// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
		_, _, _ = procSetProcessDpiAwarenessContext.Call(^uintptr(3))
	}
}

func initCommonControls() {
	icc := INITCOMMONCONTROLSEX{
		DwSize: uint32(unsafe.Sizeof(INITCOMMONCONTROLSEX{})),
		DwICC:  ICC_STANDARD_CLASSES,
	}
	_, _, _ = procInitCommonControlsEx.Call(uintptr(unsafe.Pointer(&icc)))
}

func utf16Ptr(s string) *uint16 {
	p, err := syscall.UTF16PtrFromString(s)
	if err != nil {
		p, _ = syscall.UTF16PtrFromString("")
	}
	return p
}

func getModuleHandle() windows.Handle {
	h, _, _ := procGetModuleHandleW.Call(0)
	return windows.Handle(h)
}

func getHollowBrush() windows.Handle {
	h, _, _ := procGetStockObject.Call(HOLLOW_BRUSH)
	return windows.Handle(h)
}

func applyImmersiveDarkTitlebar(hwnd windows.Handle) {
	if hwnd == 0 {
		return
	}
	dark := int32(1)
	_, _, _ = procDwmSetWindowAttr.Call(uintptr(hwnd), DWMWA_USE_IMMERSIVE_DARK_MODE, uintptr(unsafe.Pointer(&dark)), unsafe.Sizeof(dark))
	caption := ColorBgCanvas
	_, _, _ = procDwmSetWindowAttr.Call(uintptr(hwnd), DWMWA_CAPTION_COLOR, uintptr(unsafe.Pointer(&caption)), unsafe.Sizeof(caption))
	text := ColorText
	_, _, _ = procDwmSetWindowAttr.Call(uintptr(hwnd), DWMWA_TEXT_COLOR, uintptr(unsafe.Pointer(&text)), unsafe.Sizeof(text))
	border := ColorBorder
	_, _, _ = procDwmSetWindowAttr.Call(uintptr(hwnd), DWMWA_BORDER_COLOR, uintptr(unsafe.Pointer(&border)), unsafe.Sizeof(border))
}

func registerClass(name string, wndProc uintptr, bgBrush windows.Handle) error {
	cursor, _, _ := procLoadCursorW.Call(0, IDC_ARROW)
	wc := WNDCLASSEXW{
		CbSize:        uint32(unsafe.Sizeof(WNDCLASSEXW{})),
		LpfnWndProc:   wndProc,
		HInstance:     getModuleHandle(),
		HCursor:       windows.Handle(cursor),
		HbrBackground: bgBrush,
		LpszClassName: utf16Ptr(name),
	}
	atom, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
	if atom == 0 && err != nil && err != syscall.Errno(1410) {
		return err
	}
	return nil
}

func createWindow(exStyle uint32, className, text string, style uint32, x, y, w, h int, parent windows.Handle, id int) windows.Handle {
	hwnd, _, _ := procCreateWindowExW.Call(
		uintptr(exStyle),
		uintptr(unsafe.Pointer(utf16Ptr(className))),
		uintptr(unsafe.Pointer(utf16Ptr(text))),
		uintptr(style),
		uintptr(int32(x)),
		uintptr(int32(y)),
		uintptr(int32(w)),
		uintptr(int32(h)),
		uintptr(parent),
		uintptr(id),
		uintptr(getModuleHandle()),
		0,
	)
	return windows.Handle(hwnd)
}

func moveWindow(hwnd windows.Handle, x, y, w, h int, repaint bool) {
	if hwnd == 0 {
		return
	}
	rep := uintptr(0)
	if repaint {
		rep = 1
	}
	_, _, _ = procMoveWindow.Call(uintptr(hwnd), uintptr(int32(x)), uintptr(int32(y)), uintptr(int32(w)), uintptr(int32(h)), rep)
}

func bringWindowToTop(hwnd windows.Handle) {
	if hwnd == 0 {
		return
	}
	_, _, _ = procSetWindowPos.Call(uintptr(hwnd), HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE|SWP_NOSIZE|SWP_SHOWWINDOW)
}

func redrawWindowTree(hwnd windows.Handle) {
	if hwnd == 0 {
		return
	}
	_, _, _ = procRedrawWindow.Call(uintptr(hwnd), 0, 0, RDW_INVALIDATE|RDW_ERASE|RDW_ALLCHILDREN|RDW_UPDATENOW)
}

func createFont(face string, heightPx int, weight int) windows.Handle {
	h, _, _ := procCreateFontW.Call(
		uintptr(int32(-heightPx)),
		0, 0, 0,
		uintptr(weight),
		0, 0, 0,
		DEFAULT_CHARSET,
		0, 0,
		CLEARTYPE_QUALITY,
		0,
		uintptr(unsafe.Pointer(utf16Ptr(face))),
	)
	return windows.Handle(h)
}

func createSolidBrush(color uint32) windows.Handle {
	h, _, _ := procCreateSolidBrush.Call(uintptr(color))
	return windows.Handle(h)
}

func createPen(width int, color uint32) windows.Handle {
	h, _, _ := procCreatePen.Call(PS_SOLID, uintptr(width), uintptr(color))
	return windows.Handle(h)
}

func setFont(hwnd, font windows.Handle) {
	if hwnd != 0 && font != 0 {
		_, _, _ = procSendMessageW.Call(uintptr(hwnd), WM_SETFONT, uintptr(font), 1)
	}
}

// GetWindowText reads live text directly via Win32 GetWindowTextW.
func GetWindowText(hwnd windows.Handle) string {
	if hwnd == 0 {
		return ""
	}
	n, _, _ := procGetWindowTextLengthW.Call(uintptr(hwnd))
	if n == 0 {
		return ""
	}
	buf := make([]uint16, n+1)
	_, _, _ = procGetWindowTextW.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&buf[0])), n+1)
	return syscall.UTF16ToString(buf)
}

// SetWindowText updates an HWND's text via Win32 WM_SETTEXT.
func SetWindowText(hwnd windows.Handle, text string) {
	if hwnd == 0 {
		return
	}
	p := utf16Ptr(text)
	_, _, _ = procSendMessageW.Call(uintptr(hwnd), WM_SETTEXT, 0, uintptr(unsafe.Pointer(p)))
}

// SendButtonClick sends a real Win32 BM_CLICK message to a button HWND.
func SendButtonClick(hwnd windows.Handle) {
	if hwnd == 0 {
		return
	}
	_, _, _ = procSendMessageW.Call(uintptr(hwnd), BM_CLICK, 0, 0)
}

// IsWindowVisible reports Win32 IsWindowVisible for an HWND.
func IsWindowVisible(hwnd windows.Handle) bool {
	if hwnd == 0 {
		return false
	}
	r, _, _ := procIsWindowVisible.Call(uintptr(hwnd))
	return r != 0
}

// IsWindowEnabled reports Win32 IsWindowEnabled for an HWND.
func IsWindowEnabled(hwnd windows.Handle) bool {
	if hwnd == 0 {
		return false
	}
	r, _, _ := procIsWindowEnabled.Call(uintptr(hwnd))
	return r != 0
}

// GetParentHWND returns the Win32 parent HWND of child.
func GetParentHWND(hwnd windows.Handle) windows.Handle {
	if hwnd == 0 {
		return 0
	}
	r, _, _ := procGetParent.Call(uintptr(hwnd))
	return windows.Handle(r)
}

// GetRootHWND returns the top-level root HWND owning hwnd.
func GetRootHWND(hwnd windows.Handle) windows.Handle {
	if hwnd == 0 {
		return 0
	}
	r, _, _ := procGetAncestor.Call(uintptr(hwnd), GA_ROOT)
	if r == 0 {
		return hwnd
	}
	return windows.Handle(r)
}

// GetWindowBounds returns the screen RECT of hwnd.
func GetWindowBounds(hwnd windows.Handle) RECT {
	return getWindowRect(hwnd)
}

// ResizeWindow resizes a Win32 HWND and pumps layout.
func ResizeWindow(hwnd windows.Handle, width, height int) {
	rc := getWindowRect(hwnd)
	moveWindow(hwnd, int(rc.Left), int(rc.Top), width, height, true)
}

func getClientRect(hwnd windows.Handle) RECT {
	var rc RECT
	_, _, _ = procGetClientRect.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&rc)))
	return rc
}

func getWindowRect(hwnd windows.Handle) RECT {
	var rc RECT
	_, _, _ = procGetWindowRect.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&rc)))
	return rc
}

func getCursorPos() POINT {
	var pt POINT
	_, _, _ = procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	return pt
}

func fillRoundRect(hdc windows.Handle, rc RECT, radius int32, fillColor, borderColor uint32, borderWidth int) {
	brush := createSolidBrush(fillColor)
	var pen windows.Handle
	if borderWidth > 0 {
		pen = createPen(borderWidth, borderColor)
	} else {
		pen = createPen(1, fillColor)
	}
	oldBrush, _, _ := procSelectObject.Call(uintptr(hdc), uintptr(brush))
	oldPen, _, _ := procSelectObject.Call(uintptr(hdc), uintptr(pen))
	_, _, _ = procRoundRect.Call(uintptr(hdc), uintptr(rc.Left), uintptr(rc.Top), uintptr(rc.Right), uintptr(rc.Bottom), uintptr(radius), uintptr(radius))
	_, _, _ = procSelectObject.Call(uintptr(hdc), oldBrush)
	_, _, _ = procSelectObject.Call(uintptr(hdc), oldPen)
	_, _, _ = procDeleteObject.Call(uintptr(brush))
	_, _, _ = procDeleteObject.Call(uintptr(pen))
}

func drawTextRect(hdc, font windows.Handle, text string, rc RECT, color uint32, flags uint32) {
	if text == "" {
		return
	}
	u16, err := syscall.UTF16FromString(text)
	if err != nil || len(u16) <= 1 {
		return
	}
	var oldFont uintptr
	if font != 0 {
		oldFont, _, _ = procSelectObject.Call(uintptr(hdc), uintptr(font))
	}
	_, _, _ = procSetBkMode.Call(uintptr(hdc), TRANSPARENT)
	_, _, _ = procSetTextColor.Call(uintptr(hdc), uintptr(color))
	_, _, _ = procDrawTextW.Call(uintptr(hdc), uintptr(unsafe.Pointer(&u16[0])), uintptr(len(u16)-1), uintptr(unsafe.Pointer(&rc)), uintptr(flags))
	if font != 0 && oldFont != 0 {
		_, _, _ = procSelectObject.Call(uintptr(hdc), oldFont)
	}
}

func measureTextGDI(memDC, font windows.Handle, text string, maxWidth int, singleLine bool) (int, int) {
	if text == "" {
		text = "Ay"
	}
	u16, err := syscall.UTF16FromString(text)
	if err != nil || len(u16) <= 1 {
		return 0, 18
	}
	oldFont, _, _ := procSelectObject.Call(uintptr(memDC), uintptr(font))
	defer func() {
		if oldFont != 0 {
			_, _, _ = procSelectObject.Call(uintptr(memDC), oldFont)
		}
	}()
	if maxWidth < 24 {
		maxWidth = 24
	}
	rc := RECT{Left: 0, Top: 0, Right: int32(maxWidth), Bottom: 0}
	flags := uint32(DT_CALCRECT | DT_NOPREFIX)
	if singleLine {
		flags |= DT_SINGLELINE
	} else {
		flags |= DT_WORDBREAK
	}
	_, _, _ = procDrawTextW.Call(uintptr(memDC), uintptr(unsafe.Pointer(&u16[0])), uintptr(len(u16)-1), uintptr(unsafe.Pointer(&rc)), uintptr(flags))
	return int(rc.Right - rc.Left), int(rc.Bottom - rc.Top)
}

// CaptureWindowPNG renders a real Win32 HWND (including all native child controls) into a PNG image via PrintWindow.
func CaptureWindowPNG(hwnd windows.Handle, outPath string) error {
	rc := getWindowRect(hwnd)
	w := int(rc.Right - rc.Left)
	h := int(rc.Bottom - rc.Top)
	if w <= 0 || h <= 0 {
		return nil
	}
	screenDC, _, _ := procGetDC.Call(0)
	defer procReleaseDC.Call(0, screenDC)
	memDC, _, _ := procCreateCompatibleDC.Call(screenDC)
	defer procDeleteDC.Call(memDC)

	bmi := BITMAPINFO{
		BmiHeader: BITMAPINFOHEADER{
			BiSize:        uint32(unsafe.Sizeof(BITMAPINFOHEADER{})),
			BiWidth:       int32(w),
			BiHeight:      -int32(h), // top-down DIB
			BiPlanes:      1,
			BiBitCount:    32,
			BiCompression: 0,
		},
	}
	var bits unsafe.Pointer
	dib, _, _ := procCreateDIBSection.Call(memDC, uintptr(unsafe.Pointer(&bmi)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if dib == 0 || bits == nil {
		return nil
	}
	defer procDeleteObject.Call(dib)
	oldBmp, _, _ := procSelectObject.Call(memDC, dib)
	defer procSelectObject.Call(memDC, oldBmp)

	ok, _, _ := procPrintWindow.Call(uintptr(hwnd), memDC, PW_RENDERFULLCONTENT)
	if ok == 0 {
		winDC, _, _ := procGetDC.Call(uintptr(hwnd))
		_, _, _ = procBitBlt.Call(memDC, 0, 0, uintptr(w), uintptr(h), winDC, 0, 0, SRCCOPY)
		_, _, _ = procReleaseDC.Call(uintptr(hwnd), winDC)
	}

	raw := unsafe.Slice((*byte)(bits), w*h*4)
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			off := (y*w + x) * 4
			img.SetRGBA(x, y, color.RGBA{
				R: raw[off+2],
				G: raw[off+1],
				B: raw[off+0],
				A: 255,
			})
		}
	}
	f, err := os.Create(outPath)
	if err != nil {
		return err
	}
	defer f.Close()
	return png.Encode(f, img)
}

func hiWord(v uintptr) uint16 {
	return uint16((v >> 16) & 0xFFFF)
}

func loWord(v uintptr) uint16 {
	return uint16(v & 0xFFFF)
}

func signedHiWord(v uintptr) int16 {
	return int16((v >> 16) & 0xFFFF)
}

func getWindowDPI(hwnd windows.Handle) int {
	if procGetDpiForWindow.Find() == nil {
		if d, _, _ := procGetDpiForWindow.Call(uintptr(hwnd)); d > 0 {
			return int(d)
		}
	}
	return 96
}

func isCtrlDown() bool {
	s, _, _ := procGetKeyState.Call(VK_CONTROL)
	return (s & 0x8000) != 0
}

func messageBoxConfirm(owner windows.Handle, title, text string) bool {
	res, _, _ := procMessageBoxW.Call(
		uintptr(owner),
		uintptr(unsafe.Pointer(utf16Ptr(text))),
		uintptr(unsafe.Pointer(utf16Ptr(title))),
		MB_YESNO|MB_ICONWARNING,
	)
	return res == IDYES
}
