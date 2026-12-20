package tuikit

import (
	"fmt"
	"strings"
)

// Style configures foreground/background RGB and ANSI text attributes for a Cell.
type Style struct {
	FG        RGB
	BG        RGB
	Bold      bool
	Dim       bool
	Italic    bool
	Underline bool
	Reverse   bool
}

// Cell is a single character cell inside ScreenBuffer.
type Cell struct {
	Rune  rune
	Style Style
}

// Rect describes a bounding box in terminal cell coordinates.
type Rect struct {
	X, Y, W, H int
}

// Intersects reports whether two non-empty rectangles overlap by at least one cell.
func (r Rect) Intersects(other Rect) bool {
	if r.W <= 0 || r.H <= 0 || other.W <= 0 || other.H <= 0 {
		return false
	}
	return r.X < other.X+other.W && r.X+r.W > other.X &&
		r.Y < other.Y+other.H && r.Y+r.H > other.Y
}

// InBounds reports whether r lies completely inside [0, maxW) x [0, maxH).
func (r Rect) InBounds(maxW, maxH int) bool {
	return r.X >= 0 && r.Y >= 0 && r.W >= 0 && r.H >= 0 &&
		r.X+r.W <= maxW && r.Y+r.H <= maxH
}

// ScreenBuffer is a virtual 2D ANSI/Truecolor terminal framebuffer.
type ScreenBuffer struct {
	Width  int
	Height int
	cells  []Cell
}

// NewScreenBuffer allocates a width x height grid cleared to Jacquard canvas background.
func NewScreenBuffer(width, height int) *ScreenBuffer {
	if width < 1 {
		width = 1
	}
	if height < 1 {
		height = 1
	}
	sb := &ScreenBuffer{
		Width:  width,
		Height: height,
		cells:  make([]Cell, width*height),
	}
	sb.Clear(ColorBgCanvas)
	return sb
}

// Resize reallocates the buffer when terminal dimensions change.
func (s *ScreenBuffer) Resize(width, height int) {
	if width < 1 {
		width = 1
	}
	if height < 1 {
		height = 1
	}
	if s.Width == width && s.Height == height && len(s.cells) == width*height {
		return
	}
	s.Width = width
	s.Height = height
	s.cells = make([]Cell, width*height)
	s.Clear(ColorBgCanvas)
}

// Clear fills every cell with a space and the specified background color.
func (s *ScreenBuffer) Clear(bg RGB) {
	blank := Cell{Rune: ' ', Style: Style{FG: ColorText, BG: bg}}
	for i := range s.cells {
		s.cells[i] = blank
	}
}

// SetCell writes a rune and style at (x, y), clipping silently outside screen bounds.
func (s *ScreenBuffer) SetCell(x, y int, r rune, st Style) {
	if x < 0 || y < 0 || x >= s.Width || y >= s.Height {
		return
	}
	if r == 0 || r == '\n' || r == '\r' || r == '\t' {
		r = ' '
	}
	s.cells[y*s.Width+x] = Cell{Rune: r, Style: st}
}

// CellAt reads a cell at (x, y).
func (s *ScreenBuffer) CellAt(x, y int) Cell {
	if x < 0 || y < 0 || x >= s.Width || y >= s.Height {
		return Cell{Rune: ' '}
	}
	return s.cells[y*s.Width+x]
}

// FillRect fills a rectangular area with ch and st.
func (s *ScreenBuffer) FillRect(r Rect, ch rune, st Style) {
	for y := r.Y; y < r.Y+r.H; y++ {
		for x := r.X; x < r.X+r.W; x++ {
			s.SetCell(x, y, ch, st)
		}
	}
}

// DrawBox draws a rounded Unicode border (╭─╮│╰─╯), fills its interior, and optionally places a title on the top edge.
func (s *ScreenBuffer) DrawBox(r Rect, title string, borderSt, titleSt Style, fillBG RGB) {
	if r.W < 2 || r.H < 2 {
		return
	}
	fillSt := Style{FG: ColorText, BG: fillBG}
	s.FillRect(Rect{X: r.X + 1, Y: r.Y + 1, W: r.W - 2, H: r.H - 2}, ' ', fillSt)

	x2 := r.X + r.W - 1
	y2 := r.Y + r.H - 1
	s.SetCell(r.X, r.Y, '╭', borderSt)
	s.SetCell(x2, r.Y, '╮', borderSt)
	s.SetCell(r.X, y2, '╰', borderSt)
	s.SetCell(x2, y2, '╯', borderSt)

	for x := r.X + 1; x < x2; x++ {
		s.SetCell(x, r.Y, '─', borderSt)
		s.SetCell(x, y2, '─', borderSt)
	}
	for y := r.Y + 1; y < y2; y++ {
		s.SetCell(r.X, y, '│', borderSt)
		s.SetCell(x2, y, '│', borderSt)
	}

	if title != "" && r.W > 4 {
		lbl := " " + TruncateRunes(title, r.W-5) + " "
		if len([]rune(title))+2 <= r.W-2 {
			lbl = " " + title + " "
		}
		s.DrawText(r.X+1, r.Y, r.W-2, lbl, titleSt)
	}
}

// DrawHLine draws a horizontal divider rule with optional left/right tee caps.
func (s *ScreenBuffer) DrawHLine(x, y, w int, left, mid, right rune, st Style) {
	if w <= 0 {
		return
	}
	if w == 1 {
		s.SetCell(x, y, mid, st)
		return
	}
	s.SetCell(x, y, left, st)
	for i := 1; i < w-1; i++ {
		s.SetCell(x+i, y, mid, st)
	}
	s.SetCell(x+w-1, y, right, st)
}

// DrawVLine draws a vertical line.
func (s *ScreenBuffer) DrawVLine(x, y, h int, ch rune, st Style) {
	for i := 0; i < h; i++ {
		s.SetCell(x, y+i, ch, st)
	}
}

// DrawText renders a single-line string clipped to maxW columns and returns columns written.
func (s *ScreenBuffer) DrawText(x, y, maxW int, text string, st Style) int {
	if maxW <= 0 || y < 0 || y >= s.Height {
		return 0
	}
	text = strings.ReplaceAll(text, "\r\n", " ")
	text = strings.ReplaceAll(text, "\n", " ")
	text = strings.ReplaceAll(text, "\t", "  ")
	runes := []rune(text)
	if len(runes) > maxW {
		if maxW >= 2 {
			runes = append(runes[:maxW-1], '…')
		} else {
			runes = runes[:maxW]
		}
	}
	col := 0
	for _, ch := range runes {
		s.SetCell(x+col, y, ch, st)
		col++
	}
	return col
}

// DrawTextRaw renders a string without adding ellipsis, stopping at maxW.
func (s *ScreenBuffer) DrawTextRaw(x, y, maxW int, text string, st Style) int {
	if maxW <= 0 || y < 0 || y >= s.Height {
		return 0
	}
	col := 0
	for _, ch := range text {
		if ch == '\n' || ch == '\r' {
			break
		}
		if col >= maxW {
			break
		}
		s.SetCell(x+col, y, ch, st)
		col++
	}
	return col
}

// DrawTextRight aligns text to the right edge of [x, x+w).
func (s *ScreenBuffer) DrawTextRight(x, y, w int, text string, st Style) {
	runes := []rune(TruncateRunes(text, w))
	startX := x + max(0, w-len(runes))
	s.DrawText(startX, y, w, string(runes), st)
}

// DrawTextCenter centers text within [x, x+w).
func (s *ScreenBuffer) DrawTextCenter(x, y, w int, text string, st Style) {
	runes := []rune(TruncateRunes(text, w))
	startX := x + max(0, (w-len(runes))/2)
	s.DrawText(startX, y, w, string(runes), st)
}

// DrawWrapped word-wraps text into maxW columns and up to maxLines rows, returning lines drawn.
func (s *ScreenBuffer) DrawWrapped(x, y, maxW, maxLines int, text string, st Style) int {
	if maxW <= 0 || maxLines <= 0 {
		return 0
	}
	lines := WrapText(text, maxW)
	if len(lines) > maxLines {
		lines = lines[:maxLines]
		if maxW >= 2 {
			lines[maxLines-1] = TruncateRunes(lines[maxLines-1], maxW)
		}
	}
	for i, line := range lines {
		s.DrawTextRaw(x, y+i, maxW, line, st)
	}
	return len(lines)
}

// DrawBadge renders a compact semantic pill badge and returns its cell width.
func (s *ScreenBuffer) DrawBadge(x, y, maxW int, label, tone string, parentBG RGB) int {
	fg, bg, _ := ToneColors(tone)
	text := " " + label + " "
	runes := []rune(text)
	if len(runes) > maxW {
		text = TruncateRunes(text, maxW)
		runes = []rune(text)
	}
	st := Style{FG: fg, BG: bg, Bold: true}
	_ = parentBG
	s.DrawTextRaw(x, y, maxW, text, st)
	return len(runes)
}

// LineText returns the plain Unicode text of row y.
func (s *ScreenBuffer) LineText(y int) string {
	if y < 0 || y >= s.Height {
		return ""
	}
	var b strings.Builder
	b.Grow(s.Width)
	start := y * s.Width
	for x := 0; x < s.Width; x++ {
		b.WriteRune(s.cells[start+x].Rune)
	}
	return b.String()
}

// RegionText returns the plain Unicode text inside rectangle r, joined by newlines.
func (s *ScreenBuffer) RegionText(r Rect) string {
	var lines []string
	for y := r.Y; y < r.Y+r.H && y < s.Height; y++ {
		if y < 0 {
			continue
		}
		var b strings.Builder
		for x := r.X; x < r.X+r.W && x < s.Width; x++ {
			if x < 0 {
				continue
			}
			b.WriteRune(s.cells[y*s.Width+x].Rune)
		}
		lines = append(lines, strings.TrimRight(b.String(), " "))
	}
	return strings.Join(lines, "\n")
}

// PlainText dumps the entire 2D ScreenBuffer as newline-separated Unicode lines (no ANSI escapes).
func (s *ScreenBuffer) PlainText() string {
	lines := make([]string, s.Height)
	for y := 0; y < s.Height; y++ {
		lines[y] = strings.TrimRight(s.LineText(y), " ")
	}
	return strings.Join(lines, "\n")
}

// RenderANSI emits an optimized 24-bit Truecolor ANSI frame string.
func (s *ScreenBuffer) RenderANSI() string {
	var b strings.Builder
	b.Grow(s.Width * s.Height * 4)
	for y := 0; y < s.Height; y++ {
		rowStart := y * s.Width
		var cur Style
		hasStyle := false
		for x := 0; x < s.Width; x++ {
			cell := s.cells[rowStart+x]
			if !hasStyle || cell.Style != cur {
				writeSGR(&b, cell.Style)
				cur = cell.Style
				hasStyle = true
			}
			b.WriteRune(cell.Rune)
		}
		b.WriteString("\x1b[0m")
		if y < s.Height-1 {
			b.WriteByte('\n')
		}
	}
	return b.String()
}

func writeSGR(b *strings.Builder, st Style) {
	b.WriteString("\x1b[0")
	if st.Bold {
		b.WriteString(";1")
	}
	if st.Dim {
		b.WriteString(";2")
	}
	if st.Italic {
		b.WriteString(";3")
	}
	if st.Underline {
		b.WriteString(";4")
	}
	if st.Reverse {
		b.WriteString(";7")
	}
	fmt.Fprintf(b, ";38;2;%d;%d;%d;48;2;%d;%d;%dm", st.FG.R, st.FG.G, st.FG.B, st.BG.R, st.BG.G, st.BG.B)
}

// TruncateRunes clips s to maxLen runes with a trailing ellipsis when shortened.
func TruncateRunes(s string, maxLen int) string {
	if maxLen <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	if maxLen == 1 {
		return "…"
	}
	return string(r[:maxLen-1]) + "…"
}

// WrapText wraps s into lines no wider than maxW runes, preserving explicit newlines.
func WrapText(s string, maxW int) []string {
	if maxW <= 0 {
		return nil
	}
	var out []string
	paragraphs := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	for _, para := range paragraphs {
		if strings.TrimSpace(para) == "" {
			out = append(out, "")
			continue
		}
		words := strings.Fields(para)
		line := ""
		lineLen := 0
		for _, w := range words {
			wr := []rune(w)
			for len(wr) > maxW {
				if lineLen > 0 {
					out = append(out, line)
					line = ""
					lineLen = 0
				}
				out = append(out, string(wr[:maxW]))
				wr = wr[maxW:]
			}
			wStr := string(wr)
			wLen := len(wr)
			if lineLen == 0 {
				line = wStr
				lineLen = wLen
			} else if lineLen+1+wLen <= maxW {
				line += " " + wStr
				lineLen += 1 + wLen
			} else {
				out = append(out, line)
				line = wStr
				lineLen = wLen
			}
		}
		if lineLen > 0 {
			out = append(out, line)
		}
	}
	return out
}
