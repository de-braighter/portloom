package win32kit

// RGB encodes 8-bit red, green, blue into a Win32 COLORREF (0x00BBGGRR).
func RGB(r, g, b uint8) uint32 {
	return uint32(r) | uint32(g)<<8 | uint32(b)<<16
}

// Jacquard Dark Palette matching Portloom's Studio Workbench tokens.
var (
	ColorBgCanvas    = RGB(0x08, 0x0b, 0x12) // #080b12
	ColorBgSurface   = RGB(0x0d, 0x12, 0x1f) // #0d121f
	ColorBgSubcard   = RGB(0x13, 0x1b, 0x2e) // #131b2e
	ColorBgInput     = RGB(0x0a, 0x0f, 0x1a) // #0a0f1a
	ColorBgHover     = RGB(0x1a, 0x25, 0x3d) // #1a253d
	ColorBorder      = RGB(0x1e, 0x29, 0x3b) // #1e293b
	ColorBorderLight = RGB(0x33, 0x41, 0x55) // #334155

	ColorCyan    = RGB(0x22, 0xd3, 0xee) // #22d3ee
	ColorCyanDim = RGB(0x0c, 0x2a, 0x36)
	ColorPrimary = RGB(0x38, 0xbd, 0xf8) // #38bdf8
	ColorPrimBg  = RGB(0x0e, 0x2a, 0x42)

	ColorSuccess   = RGB(0x4a, 0xde, 0x80) // #4ade80
	ColorSuccessBg = RGB(0x0c, 0x29, 0x1d)
	ColorWarning   = RGB(0xfb, 0x92, 0x3c) // #fb923c
	ColorWarningBg = RGB(0x33, 0x1f, 0x0d)
	ColorDanger    = RGB(0xf8, 0x71, 0x71) // #f87171
	ColorDangerBg  = RGB(0x33, 0x14, 0x18)

	ColorText        = RGB(0xe2, 0xe8, 0xf0) // #e2e8f0
	ColorTextMuted   = RGB(0x94, 0xa3, 0xb8) // #94a3b8
	ColorTextDim     = RGB(0x64, 0x74, 0x8b) // #64748b
	ColorTextInverse = RGB(0x08, 0x0b, 0x12)
)

// ToneColors maps a semantic Portloom tone to (foreground, background, border).
func ToneColors(tone string) (fg, bg, border uint32) {
	switch tone {
	case "primary":
		return ColorPrimary, ColorPrimBg, ColorPrimary
	case "info":
		return ColorCyan, ColorCyanDim, ColorCyan
	case "success":
		return ColorSuccess, ColorSuccessBg, ColorSuccess
	case "warning":
		return ColorWarning, ColorWarningBg, ColorWarning
	case "danger":
		return ColorDanger, ColorDangerBg, ColorDanger
	default:
		return ColorText, ColorBgSubcard, ColorBorderLight
	}
}
