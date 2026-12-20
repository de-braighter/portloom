package tuikit

import (
	"bytes"
	"unicode/utf8"
)

// KeyCode identifies logical keyboard events decoded from VT100/ANSI input or injected by tests.
type KeyCode int

const (
	KeyNone KeyCode = iota
	KeyRunes
	KeyEnter
	KeyTab
	KeyShiftTab
	KeyEsc
	KeyUp
	KeyDown
	KeyLeft
	KeyRight
	KeyBackspace
	KeyDelete
	KeyHome
	KeyEnd
	KeyCtrlJ
	KeyCtrlQ
	KeyCtrlC
	KeyCtrlL
	KeyCtrlT
	KeyCtrlR
)

// KeyEvent represents a single decoded terminal keyboard event.
type KeyEvent struct {
	Code  KeyCode
	Runes []rune
	Ctrl  bool
	Shift bool
	Alt   bool
}

// String returns a concise human-readable key name for logs and error messages.
func (k KeyEvent) String() string {
	switch k.Code {
	case KeyRunes:
		return string(k.Runes)
	case KeyEnter:
		return "Enter"
	case KeyTab:
		return "Tab"
	case KeyShiftTab:
		return "Shift+Tab"
	case KeyEsc:
		return "Esc"
	case KeyUp:
		return "Up"
	case KeyDown:
		return "Down"
	case KeyLeft:
		return "Left"
	case KeyRight:
		return "Right"
	case KeyBackspace:
		return "Backspace"
	case KeyDelete:
		return "Delete"
	case KeyHome:
		return "Home"
	case KeyEnd:
		return "End"
	case KeyCtrlJ:
		return "Ctrl+J"
	case KeyCtrlQ:
		return "Ctrl+Q"
	case KeyCtrlC:
		return "Ctrl+C"
	case KeyCtrlL:
		return "Ctrl+L"
	case KeyCtrlT:
		return "Ctrl+T"
	case KeyCtrlR:
		return "Ctrl+R"
	default:
		return "None"
	}
}

// DecodeKeyInput parses one KeyEvent from a raw VT100/ANSI/UTF-8 byte stream.
// Returns (event, bytesConsumed). If bytesConsumed == 0, more bytes are needed.
func DecodeKeyInput(buf []byte) (KeyEvent, int) {
	if len(buf) == 0 {
		return KeyEvent{}, 0
	}
	b := buf[0]

	if b == 0x1b {
		if len(buf) == 1 {
			return KeyEvent{Code: KeyEsc}, 1
		}
		if buf[1] == '[' {
			if len(buf) < 3 {
				return KeyEvent{Code: KeyEsc}, 1
			}
			// Check Kitty / modifyOtherKeys Ctrl+J sequences (e.g. ESC [ 106 ; 5 u).
			if bytes.HasPrefix(buf, []byte("\x1b[106;5u")) {
				return KeyEvent{Code: KeyCtrlJ, Ctrl: true}, 8
			}
			switch buf[2] {
			case 'A':
				return KeyEvent{Code: KeyUp}, 3
			case 'B':
				return KeyEvent{Code: KeyDown}, 3
			case 'C':
				return KeyEvent{Code: KeyRight}, 3
			case 'D':
				return KeyEvent{Code: KeyLeft}, 3
			case 'H':
				return KeyEvent{Code: KeyHome}, 3
			case 'F':
				return KeyEvent{Code: KeyEnd}, 3
			case 'Z':
				return KeyEvent{Code: KeyShiftTab, Shift: true}, 3
			case '3':
				if len(buf) >= 4 && buf[3] == '~' {
					return KeyEvent{Code: KeyDelete}, 4
				}
			}
			// Consume unrecognized CSI sequence cleanly up to final byte (0x40..0x7E).
			for i := 2; i < len(buf); i++ {
				if buf[i] >= 0x40 && buf[i] <= 0x7e {
					return KeyEvent{Code: KeyNone}, i + 1
				}
			}
			return KeyEvent{Code: KeyEsc}, 1
		}
		if buf[1] == 'O' && len(buf) >= 3 {
			switch buf[2] {
			case 'H':
				return KeyEvent{Code: KeyHome}, 3
			case 'F':
				return KeyEvent{Code: KeyEnd}, 3
			}
			return KeyEvent{Code: KeyNone}, 3
		}
		if buf[1] == 'j' || buf[1] == 'J' {
			return KeyEvent{Code: KeyCtrlJ, Ctrl: true}, 2
		}
		return KeyEvent{Code: KeyEsc}, 1
	}

	switch b {
	case '\r':
		return KeyEvent{Code: KeyEnter}, 1
	case '\n':
		// In raw VT terminal mode Ctrl+J emits LF (0x0A) while Enter emits CR (0x0D).
		return KeyEvent{Code: KeyCtrlJ, Ctrl: true}, 1
	case '\t':
		return KeyEvent{Code: KeyTab}, 1
	case 0x7f, 0x08:
		return KeyEvent{Code: KeyBackspace}, 1
	case 0x03:
		return KeyEvent{Code: KeyCtrlC, Ctrl: true}, 1
	case 0x0c:
		return KeyEvent{Code: KeyCtrlL, Ctrl: true}, 1
	case 0x11:
		return KeyEvent{Code: KeyCtrlQ, Ctrl: true}, 1
	case 0x12:
		return KeyEvent{Code: KeyCtrlR, Ctrl: true}, 1
	case 0x14:
		return KeyEvent{Code: KeyCtrlT, Ctrl: true}, 1
	}

	if b < 0x20 {
		return KeyEvent{Code: KeyNone}, 1
	}
	r, size := utf8.DecodeRune(buf)
	if r == utf8.RuneError && size == 1 {
		return KeyEvent{Code: KeyNone}, 1
	}
	return KeyEvent{Code: KeyRunes, Runes: []rune{r}}, size
}
