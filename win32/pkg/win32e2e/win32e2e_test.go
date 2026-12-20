//go:build windows

package win32e2e

import (
	"path/filepath"
	"runtime"
	"testing"
)

var defaultE2ESpecPath = func() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", "ui", "examples", "orders-ui", "contracts", "orders.ui-e2e.portloom.yaml"))
}()

func TestNativeWin32ContractsE2E(t *testing.T) {
	runner, err := NewRunner(defaultE2ESpecPath)
	if err != nil {
		t.Fatalf("NewRunner failed: %v", err)
	}
	defer runner.Close()

	t.Run("1_WitnessCoverage", func(t *testing.T) {
		n, err := runner.CheckWitnessCoverage()
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("PASS: %d/19 OpenAPI operations + 3/3 custom hooks covered (0 gaps)", n)
	})

	t.Run("2_Layer0RouteAccessAndScopes", func(t *testing.T) {
		n, err := runner.CheckLayer0Access()
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("PASS: %d Layer-0 route access & scope-gating checks verified on real Win32 HWNDs", n)
	})

	t.Run("3_ConditionRuleVariants", func(t *testing.T) {
		if err := runner.CheckConditionVariants(); err != nil {
			t.Fatal(err)
		}
		t.Log("PASS: maintenanceOn vs maintenanceOff verified on live Win32 /login HWND")
	})

	t.Run("4_I18nAndTemplateLeaks_EN_DE", func(t *testing.T) {
		checks, totalControls, err := runner.CheckI18nLeaks()
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("PASS: %d page/locale scans (%d Win32 GetWindowTextW inspections) with 0 leaks", checks, totalControls)
	})

	t.Run("5_CustomHookMicroSteps", func(t *testing.T) {
		n, err := runner.CheckCustomHookWitnesses()
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("PASS: %d custom-hook ARIA micro-steps verified on native Win32 child HWNDs", n)
	})

	t.Run("6a_Journey_deepLinkMfaReturnAndCancelConfirm", func(t *testing.T) {
		n, err := runner.RunJourney("deepLinkMfaReturnAndCancelConfirm")
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("PASS: deepLinkMfaReturnAndCancelConfirm completed all %d steps via WM_SETTEXT/BM_CLICK/GetWindowTextW", n)
	})

	t.Run("6b_Journey_NativeWin32ComposerPromote", func(t *testing.T) {
		n, err := runner.RunComposerPromotionJourney()
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("PASS: Composer Merge-in-test -> Ctrl+J -> Promote completed all %d steps on native Win32 HWNDs", n)
	})
}
