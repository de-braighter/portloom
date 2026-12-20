//go:build !windows

package tuikit

import (
	"os"
	"strconv"
)

// TerminalState is a no-op stub on non-Windows targets (SSH/POSIX terminals still use VT100 output).
type TerminalState struct{}

// EnableRawTerminal returns an empty state when building outside Windows.
func EnableRawTerminal() (*TerminalState, error) {
	return &TerminalState{}, nil
}

// Restore is a no-op on non-Windows targets.
func (t *TerminalState) Restore() {}

// TerminalSize reads COLUMNS and LINES env vars with a 120x40 default.
func TerminalSize() (width, height int) {
	w, h := 120, 40
	if v, err := strconv.Atoi(os.Getenv("COLUMNS")); err == nil && v >= 60 {
		w = v
	}
	if v, err := strconv.Atoi(os.Getenv("LINES")); err == nil && v >= 20 {
		h = v
	}
	return w, h
}
