//go:build windows

package win32e2e

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
	"portloom.dev/portloom-win32/pkg/uiclient"
	"portloom.dev/portloom-win32/pkg/win32kit"
)

func TestZeroSiblingOverlapAndSnapshots(t *testing.T) {
	runner, err := NewRunner(defaultE2ESpecPath)
	if err != nil {
		t.Fatalf("NewRunner failed: %v", err)
	}
	defer runner.Close()

	snapDir := os.Getenv("PORTLOOM_SNAPSHOT_DIR")
	if snapDir != "" {
		_ = os.MkdirAll(snapDir, 0o755)
	}

	type screenCase struct {
		name   string
		actor  string
		locale string
		width  int
		height int
		route  string
		dialog string
	}

	cases := []screenCase{
		{"01_login_en", "anonymous", "en", 1380, 880, "/login", ""},
		{"02_help_en", "anonymous", "en", 1380, 880, "/help", ""},
		{"03_orders_list_en", "manager", "en", 1380, 880, "/orders", ""},
		{"04_orders_create_modal", "manager", "en", 1380, 880, "/orders", "create"},
		{"05_order_detail_en", "manager", "en", 1380, 880, "/orders/" + uiclient.DemoOrderDraft, ""},
		{"06_customers_list_de", "manager", "de", 1380, 880, "/customers", ""},
		{"06b_customer_detail_de", "manager", "de", 1380, 880, "/customers/" + uiclient.DemoCustAcme, ""},
		{"07_composer_conflict_en", "manager", "en", 1380, 880, "/composer/panel-chips", ""},
		{"08_composer_compact_de", "manager", "de", 1180, 760, "/composer/panel-chips", ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var collisions []string
			err := runner.onUI(func() error {
				runner.sim.SetVariant("getPublicSystemStatus", "maintenanceOn")
				runner.rt.Translator.SetLocale(tc.locale)
				runner.rt.SetSession(runner.actorSession(tc.actor))
				win32kit.ResizeWindow(runner.win.HWND(), tc.width, tc.height)
				runner.win.PumpMessages()

				_ = runner.navigate(tc.route)
				if tc.dialog != "" {
					runner.rt.OpenDialog = tc.dialog
					runner.win.Rebuild()
					runner.win.PumpMessages()
				}

				collisions = detectSiblingOverlaps(runner.win.Registry().All())
				if snapDir != "" {
					out := filepath.Join(snapDir, tc.name+".png")
					_ = win32kit.CaptureWindowPNG(runner.win.HWND(), out)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if len(collisions) > 0 {
				for _, c := range collisions {
					t.Errorf("HWND overlap: %s", c)
				}
			}
		})
	}

	// Also audit the full standalone InMemoryMockTransport dataset (4 orders, 4 change sets, 3 diff nodes).
	t.Run("09_standalone_mock_composer_and_orders", func(t *testing.T) {
		var collisions []string
		prevTr := runner.rt.Transport
		defer func() { runner.rt.Transport = prevTr }()

		err := runner.onUI(func() error {
			runner.rt.Transport = uiclient.NewInMemoryMockTransport(runner.bundle)
			runner.rt.Translator.SetLocale("en")
			runner.rt.SetSession(runner.actorSession("manager"))
			win32kit.ResizeWindow(runner.win.HWND(), 1380, 880)
			runner.win.PumpMessages()

			for idx, route := range []string{"/orders", "/composer/panel-chips"} {
				_ = runner.navigate(route)
				collisions = append(collisions, detectSiblingOverlaps(runner.win.Registry().All())...)
				if snapDir != "" {
					out := filepath.Join(snapDir, fmt.Sprintf("09_mock_%d.png", idx+1))
					_ = win32kit.CaptureWindowPNG(runner.win.HWND(), out)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(collisions) > 0 {
			for _, c := range collisions {
				t.Errorf("Mock HWND overlap: %s", c)
			}
		}
	})
}

func detectSiblingOverlaps(ctrls []*win32kit.SemanticControl) []string {
	byParent := map[windows.Handle][]*win32kit.SemanticControl{}
	for _, c := range ctrls {
		if c.HWND == 0 || !win32kit.IsWindowVisible(c.HWND) {
			continue
		}
		p := win32kit.GetParentHWND(c.HWND)
		if p == 0 {
			continue
		}
		byParent[p] = append(byParent[p], c)
	}

	var overlaps []string
	for _, list := range byParent {
		for i := 0; i < len(list); i++ {
			a := list[i]
			ra := win32kit.GetWindowBounds(a.HWND)
			for j := i + 1; j < len(list); j++ {
				b := list[j]
				rb := win32kit.GetWindowBounds(b.HWND)
				// Strict interior intersection (> 1px tolerance for shared 1px borders).
				ix1 := max(ra.Left, rb.Left)
				iy1 := max(ra.Top, rb.Top)
				ix2 := min(ra.Right, rb.Right)
				iy2 := min(ra.Bottom, rb.Bottom)
				if ix2-ix1 > 1 && iy2-iy1 > 1 {
					overlaps = append(overlaps, fmt.Sprintf("%s(%q)[%d,%d..%d,%d] overlaps %s(%q)[%d,%d..%d,%d]",
						a.Kind, a.AccessibleName, ra.Left, ra.Top, ra.Right, ra.Bottom,
						b.Kind, b.AccessibleName, rb.Left, rb.Top, rb.Right, rb.Bottom))
				}
			}
		}
	}
	return overlaps
}
