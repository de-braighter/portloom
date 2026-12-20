//go:build windows

package tuikit

import (
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	enableProcessedInput       = 0x0001
	enableLineInput            = 0x0002
	enableEchoInput            = 0x0004
	enableVirtualTerminalInput = 0x0200
)

// TerminalState stores the original Windows console modes for clean restoration on exit.
type TerminalState struct {
	inHandle  windows.Handle
	outHandle windows.Handle
	inMode    uint32
	outMode   uint32
	origCP    uint32
	origOutCP uint32
}

var (
	kernel32               = syscall.NewLazyDLL("kernel32.dll")
	procSetConsoleCP       = kernel32.NewProc("SetConsoleCP")
	procSetConsoleOutputCP = kernel32.NewProc("SetConsoleOutputCP")
	procGetConsoleCP       = kernel32.NewProc("GetConsoleCP")
	procGetConsoleOutputCP = kernel32.NewProc("GetConsoleOutputCP")
)

// EnableRawTerminal switches stdin/stdout to VT100 raw ANSI/Truecolor UTF-8 mode without CGo.
func EnableRawTerminal() (*TerminalState, error) {
	inH := windows.Handle(os.Stdin.Fd())
	outH := windows.Handle(os.Stdout.Fd())

	var inMode, outMode uint32
	if err := windows.GetConsoleMode(inH, &inMode); err != nil {
		return nil, err
	}
	if err := windows.GetConsoleMode(outH, &outMode); err != nil {
		return nil, err
	}

	origCP, _, _ := procGetConsoleCP.Call()
	origOutCP, _, _ := procGetConsoleOutputCP.Call()

	newIn := (inMode &^ (enableEchoInput | enableLineInput | enableProcessedInput)) | enableVirtualTerminalInput
	if err := windows.SetConsoleMode(inH, newIn); err != nil {
		return nil, err
	}
	newOut := outMode | windows.ENABLE_VIRTUAL_TERMINAL_PROCESSING | windows.DISABLE_NEWLINE_AUTO_RETURN
	if err := windows.SetConsoleMode(outH, newOut); err != nil {
		_ = windows.SetConsoleMode(inH, inMode)
		return nil, err
	}
	_, _, _ = procSetConsoleCP.Call(65001)
	_, _, _ = procSetConsoleOutputCP.Call(65001)

	return &TerminalState{
		inHandle:  inH,
		outHandle: outH,
		inMode:    inMode,
		outMode:   outMode,
		origCP:    uint32(origCP),
		origOutCP: uint32(origOutCP),
	}, nil
}

// Restore reverts the Windows console modes and code pages.
func (t *TerminalState) Restore() {
	if t == nil {
		return
	}
	_ = windows.SetConsoleMode(t.inHandle, t.inMode)
	_ = windows.SetConsoleMode(t.outHandle, t.outMode)
	if t.origCP != 0 {
		_, _, _ = procSetConsoleCP.Call(uintptr(t.origCP))
	}
	if t.origOutCP != 0 {
		_, _, _ = procSetConsoleOutputCP.Call(uintptr(t.origOutCP))
	}
}

// TerminalSize queries the active Windows console window size, defaulting to 120x40.
func TerminalSize() (width, height int) {
	outH := windows.Handle(os.Stdout.Fd())
	var info windows.ConsoleScreenBufferInfo
	if err := windows.GetConsoleScreenBufferInfo(outH, &info); err != nil {
		return 120, 40
	}
	w := int(info.Window.Right-info.Window.Left) + 1
	h := int(info.Window.Bottom-info.Window.Top) + 1
	if w < 60 || h < 20 {
		return 120, 40
	}
	_ = unsafe.Sizeof(info)
	return w, h
}
