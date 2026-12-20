package tuie2e

import (
	"path/filepath"
	"runtime"
	"testing"
)

var defaultE2EPath = func() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", "ui", "examples", "orders-ui", "contracts", "orders.ui-e2e.portloom.yaml"))
}()

func TestPortloomTerminalUIE2E(t *testing.T) {
	runner, err := NewRunner(defaultE2EPath)
	if err != nil {
		t.Fatalf("NewRunner failed: %v", err)
	}
	defer runner.Close()

	var report SuiteReport

	t.Run("1_WitnessCoverage", func(t *testing.T) {
		n, err := runner.CheckWitnessCoverage()
		if err != nil {
			t.Fatal(err)
		}
		report.WitnessCoverageOK = n
		t.Logf("PASS: %d/19 referenced operations + all 3 custom hooks covered (0 gaps)", n)
	})

	t.Run("2_Layer0AccessAndScopeGating", func(t *testing.T) {
		n, err := runner.CheckLayer0Access()
		if err != nil {
			t.Fatal(err)
		}
		report.RoutesVerified = n
		t.Logf("PASS: %d Layer-0 route/scope checks passed (anonymous, ordersClerk, manager)", n)
	})

	t.Run("3_ConditionRuleVariants", func(t *testing.T) {
		if err := runner.CheckConditionVariants(); err != nil {
			t.Fatal(err)
		}
		t.Log("PASS: maintenanceOn / maintenanceOff verified on rendered ScreenBuffer")
	})

	t.Run("4_I18nTemplateLeaksAndLayoutOverlaps", func(t *testing.T) {
		i18nChecks, overlapChecks, widgets, err := runner.CheckI18nAndLayout()
		if err != nil {
			t.Fatal(err)
		}
		report.I18nChecks = i18nChecks
		report.OverlapChecks = overlapChecks
		report.WidgetsInspected = widgets
		t.Logf("PASS: %d i18n/template scans + %d overlap checks (120x40 & 160x48, en & de, %d semantic widgets inspected)", i18nChecks, overlapChecks, widgets)
	})

	t.Run("5_CustomHookMicroSteps", func(t *testing.T) {
		n, err := runner.CheckCustomHookWitnesses()
		if err != nil {
			t.Fatal(err)
		}
		report.HookStepsPassed = n
		t.Logf("PASS: %d custom-hook ARIA micro-steps verified on 2D ScreenBuffer (semantic-node-diff, concept-live-preview, promotion-lineage-bar)", n)
	})

	t.Run("6a_DeepLinkMfaReturnAndCancelConfirm", func(t *testing.T) {
		n, err := runner.RunJourney("deepLinkMfaReturnAndCancelConfirm")
		if err != nil {
			t.Fatal(err)
		}
		report.JourneySteps = n
		t.Logf("PASS: deepLinkMfaReturnAndCancelConfirm (%d keyboard-driven steps, interactive ConfirmModal dismiss vs accept)", n)
	})

	t.Run("6b_ComposerPromotionFlow", func(t *testing.T) {
		n, err := runner.RunComposerPromotionJourney()
		if err != nil {
			t.Fatal(err)
		}
		report.ComposerSteps = n
		t.Logf("PASS: Composer promotion flow (%d keyboard steps: Merge in test -> Ctrl+J -> Promote -> concept-map@135)", n)
	})

	t.Logf("SUMMARY: %+v", report)
}
