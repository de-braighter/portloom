package tuikit

import (
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"portloom.dev/portloom-tui/pkg/uiclient"
)

var testContractsDir = func() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", "ui", "examples", "orders-ui", "contracts"))
}()

func TestScreenBufferBoxAndANSI(t *testing.T) {
	sb := NewScreenBuffer(30, 6)
	sb.DrawBox(Rect{X: 0, Y: 0, W: 30, H: 6}, "Jacquard", Style{FG: ColorCyan, BG: ColorBgSurface}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)
	sb.DrawText(2, 2, 26, "Graph truth", Style{FG: ColorText, BG: ColorBgSurface})

	plain := sb.PlainText()
	if !strings.Contains(plain, "╭") || !strings.Contains(plain, "╯") || !strings.Contains(plain, "Graph truth") {
		t.Fatalf("unexpected plain output:\n%s", plain)
	}
	ansi := sb.RenderANSI()
	if !strings.Contains(ansi, "38;2;34;211;238;") {
		t.Fatalf("expected truecolor Cyan foreground escape in ANSI output")
	}
	if !strings.Contains(ansi, "\x1b[0m") {
		t.Fatalf("expected ANSI reset sequence at end of lines")
	}
}

func TestDecodeKeyInput(t *testing.T) {
	cases := []struct {
		raw  []byte
		want KeyCode
	}{
		{[]byte("\t"), KeyTab},
		{[]byte("\x1b[Z"), KeyShiftTab},
		{[]byte("\r"), KeyEnter},
		{[]byte("\n"), KeyCtrlJ},
		{[]byte("\x1b[106;5u"), KeyCtrlJ},
		{[]byte("\x1b[A"), KeyUp},
		{[]byte("\x1b[B"), KeyDown},
		{[]byte("\x1b[C"), KeyRight},
		{[]byte("\x1b[D"), KeyLeft},
		{[]byte("\x1b"), KeyEsc},
		{[]byte{0x7f}, KeyBackspace},
		{[]byte{0x0c}, KeyCtrlL},
		{[]byte{0x11}, KeyCtrlQ},
		{[]byte("ä"), KeyRunes},
	}
	for _, tc := range cases {
		ev, n := DecodeKeyInput(tc.raw)
		if n == 0 || ev.Code != tc.want {
			t.Errorf("DecodeKeyInput(%q) = (%v, %d), want %v", tc.raw, ev.Code, n, tc.want)
		}
	}
}

func TestTUIAppKeyboardComposerFlowAndNoOverlaps(t *testing.T) {
	bundle, err := uiclient.LoadContracts(testContractsDir)
	if err != nil {
		t.Fatal(err)
	}
	mock := uiclient.NewInMemoryMockTransport(bundle)
	rt := uiclient.NewAppRuntime(bundle, mock, "en")
	rt.SetSession(&uiclient.ActorSession{
		Token:       "demo",
		DisplayName: "Test Manager",
		Scopes:      []string{"orders:read", "orders:write", "orders:approve", "customers:read"},
	})
	if err := rt.Navigate("/composer/panel-chips"); err != nil {
		t.Fatal(err)
	}

	app := NewTUIApp(rt, 120, 40)
	app.Render()
	if issues := app.Registry.CheckLayoutOverlaps(120, 40); len(issues) > 0 {
		t.Fatalf("composer 120x40 overlaps:\n%s", strings.Join(issues, "\n"))
	}

	plain := app.Screen.PlainText()
	for _, want := range []string{
		"Promote panel-chips into concept-map",
		"Preview · test definitions over production data · concept:C08",
		"Promotion lineage",
		"Merge in test",
		"concept-map@134",
		"[BLOCKED: Judge]",
	} {
		if !strings.Contains(plain, want) {
			t.Fatalf("missing %q on rendered composer screen:\n%s", want, plain)
		}
	}

	// Tab to "Merge in test" button and press Enter.
	for i := 0; i < 40; i++ {
		w, ok := app.Registry.FindByID(app.FocusedID)
		if ok && w.OperationID == "resolveChangeSetConflict" && w.Label == "Merge in test" {
			break
		}
		app.HandleKey(KeyEvent{Code: KeyTab})
	}
	app.HandleKey(KeyEvent{Code: KeyEnter})

	cs := rt.PageData["activeChange"].(map[string]any)
	if cs["status"] != "OPEN" {
		t.Fatalf("expected OPEN after Merge in test, got %v", cs["status"])
	}

	// Press real Ctrl+J -> Judge!
	app.HandleKey(KeyEvent{Code: KeyCtrlJ, Ctrl: true})
	cs = rt.PageData["activeChange"].(map[string]any)
	if cs["status"] != "READY" {
		t.Fatalf("expected READY after Ctrl+J, got %v", cs["status"])
	}

	// Tab to Promote and press Enter.
	for i := 0; i < 40; i++ {
		w, ok := app.Registry.FindByID(app.FocusedID)
		if ok && w.OperationID == "promoteChangeSet" {
			break
		}
		app.HandleKey(KeyEvent{Code: KeyTab})
	}
	app.HandleKey(KeyEvent{Code: KeyEnter})
	if !strings.Contains(app.Screen.PlainText(), "concept-map@135") {
		t.Fatalf("expected concept-map@135 on screen after Promote:\n%s", app.Screen.PlainText())
	}
}
