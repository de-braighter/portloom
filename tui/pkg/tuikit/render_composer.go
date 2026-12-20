package tuikit

import (
	"fmt"
	"strings"

	"portloom.dev/portloom-tui/pkg/uiclient"
)

// Shell #4: custom.studio-workbench (4-zone layout: topbar, leftRail, main, rightGate, footer)
func (a *TUIApp) renderComposerWorkbench(page uiclient.PageDefinition, w, h int) {
	a.renderNavBar(w)
	cs, _ := a.Runtime.PageData["activeChange"].(map[string]any)

	// Zone 1: topbar (rows 3..6, height 4).
	topRect := Rect{X: 0, Y: 3, W: w, H: 4}
	a.renderComposerTopbar(page, cs, topRect)

	// Middle 3-column workbench (rows 7 .. h-8).
	midY := 7
	midH := max(18, h-14)
	leftW := 25
	rightW := 28
	if w >= 150 {
		leftW = 32
		rightW = 38
	}
	mainW := max(40, w-leftW-rightW-2)
	mainX := leftW + 1
	rightX := mainX + mainW + 1

	// Zone 2: leftRail
	a.renderComposerLeftRail(page, Rect{X: 0, Y: midY, W: leftW, H: midH})

	// Zone 3: main (semantic-node-diff + concept-live-preview)
	previewH := 8
	if midH >= 30 {
		previewH = 10
	}
	diffH := midH - previewH
	var diffBlk uiclient.Block
	for _, b := range page.Blocks {
		if b.CustomHook == "semantic-node-diff" {
			diffBlk = b
			break
		}
	}
	a.renderSemanticNodeDiff(Rect{X: mainX, Y: midY, W: mainW, H: diffH}, diffBlk, cs)
	a.renderConceptLivePreview(Rect{X: mainX, Y: midY + diffH, W: mainW, H: previewH}, cs)

	// Zone 4: rightGate
	a.renderComposerRightGate(cs, Rect{X: rightX, Y: midY, W: rightW, H: midH})

	// Zone 5: footer (promotion-lineage-bar, rows h-7 .. h-3, height 5)
	a.renderPromotionLineageBar(Rect{X: 0, Y: midY + midH, W: w, H: 5}, cs)
}

func (a *TUIApp) renderComposerTopbar(page uiclient.PageDefinition, cs map[string]any, rect Rect) {
	tr := a.Runtime.Translator
	a.Screen.DrawBox(rect, "Composer · Guarded Flow Bar", Style{FG: ColorBorderLight, BG: ColorBgSurface}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	var calloutBlk, flowBlk *uiclient.Block
	for i := range page.Blocks {
		b := &page.Blocks[i]
		if b.Slot != "topbar" {
			continue
		}
		if b.Kind == "content" && b.Variant == "callout" {
			calloutBlk = b
		} else if b.Kind == "act" && b.Variant == "flow-bar" {
			flowBlk = b
		}
	}

	var allowed []string
	blocked := map[string]string{}
	if flowBlk != nil {
		allowed, blocked = a.Runtime.ActiveFlows(*flowBlk)
	}

	// Render flow-bar buttons right-aligned on row rect.Y+1.
	flowOps := []struct {
		opID   string
		hint   string
		defLbl string
	}{
		{"judgeChangeSet", " ^J", "Judge"},
		{"promoteChangeSet", "", "Promote"},
		{"revertChangeSet", "", "Revert…"},
	}
	rx := rect.X + rect.W - 2
	for i := len(flowOps) - 1; i >= 0; i-- {
		fo := flowOps[i]
		ux := uiclient.FlowUxHint{Tone: "neutral"}
		if flowBlk != nil {
			if h, ok := flowBlk.FlowUx[fo.opID]; ok {
				ux = h
			}
		}
		lbl := tr.T(ux.LabelKey)
		if lbl == "" || lbl == ux.LabelKey {
			lbl = fo.defLbl
		}
		btnText := lbl + fo.hint
		bw := len([]rune(btnText)) + 4
		rx -= bw
		enabled := slicesContains(allowed, fo.opID)
		reason := blocked[fo.opID]
		opCopy := fo.opID
		uxCopy := ux
		var onSuccess *uiclient.Reaction
		if flowBlk != nil {
			onSuccess = flowBlk.OnSuccess
		}
		a.drawButton(rx, rect.Y+1, bw, btnText, ux.Tone, enabled, enabled && ux.Tone == "primary", &SemanticWidget{
			ID: "flow:" + fo.opID, Slot: "topbar", Kind: "button", OperationID: fo.opID,
			Label: lbl, BlockedReason: reason,
			OnActivate: func() {
				a.RequestAction(opCopy, a.Runtime.CurrentParams, nil, onSuccess, uxCopy.ConfirmKey)
			},
		})
		rx -= 1
	}

	// Callout summary left of flow buttons.
	calloutText := ""
	if calloutBlk != nil && calloutBlk.TextTemplate != "" {
		calloutText = uiclient.InterpolateTemplate(calloutBlk.TextTemplate, a.Runtime.Scope(cs))
	}
	availW := max(10, rx-rect.X-3)
	a.Screen.DrawText(rect.X+2, rect.Y+1, availW, calloutText, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
	if cs != nil {
		st := uiclient.FormatScalar(cs["status"])
		if st != "" {
			a.registerWidget(&SemanticWidget{
				ID: "topbar:status-callout", Slot: "topbar", Kind: "callout", Role: "status",
				Label: calloutText, Tone: a.Runtime.Bundle.FieldTone("ChangeSetDto", "status", st),
				Rect: Rect{X: rect.X + 2, Y: rect.Y + 1, W: min(len([]rune(calloutText)), availW), H: 1},
			})
		}
	}

	// Blocked reason strip on row rect.Y+2.
	if len(blocked) > 0 {
		var parts []string
		for _, opID := range []string{"judgeChangeSet", "promoteChangeSet", "revertChangeSet"} {
			if reason, ok := blocked[opID]; ok && reason != "" {
				parts = append(parts, fmt.Sprintf("[BLOCKED: %s] %s", shortOpName(opID), reason))
			}
		}
		line := strings.Join(parts, "  ·  ")
		a.Screen.DrawText(rect.X+2, rect.Y+2, rect.W-4, line, Style{FG: ColorWarning, BG: ColorBgSurface})
		a.registerWidget(&SemanticWidget{
			ID: "topbar:blocked", Slot: "topbar", Kind: "callout", Role: "status",
			Label: line, Tone: "warning", Rect: Rect{X: rect.X + 2, Y: rect.Y + 2, W: min(len([]rune(line)), rect.W-4), H: 1},
		})
	} else {
		msg := "✓ Gate green — promote commit ready (or already terminal)."
		if cs != nil && uiclient.FormatScalar(cs["status"]) == "PROMOTED" {
			msg = fmt.Sprintf("✓ Promoted cleanly into %s.", uiclient.FormatScalar(cs["productiveTarget"]))
		}
		a.Screen.DrawText(rect.X+2, rect.Y+2, rect.W-4, msg, Style{FG: ColorSuccess, BG: ColorBgSurface})
	}
}

func shortOpName(opID string) string {
	switch opID {
	case "judgeChangeSet":
		return "Judge"
	case "promoteChangeSet":
		return "Promote"
	case "revertChangeSet":
		return "Revert"
	default:
		return opID
	}
}

func (a *TUIApp) renderComposerLeftRail(page uiclient.PageDefinition, rect Rect) {
	tr := a.Runtime.Translator
	a.Screen.DrawBox(rect, tr.T("composer.left.title"), Style{FG: ColorBorder, BG: ColorBgSurface}, Style{FG: ColorTextMuted, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	items := a.findComposerListItems()
	activeID := a.Runtime.CurrentParams["id"]
	curY := rect.Y + 1
	innerW := rect.W - 2

	for i, it := range items {
		if curY+2 >= rect.Y+rect.H-3 {
			break
		}
		csID := uiclient.FormatScalar(it["id"])
		status := uiclient.FormatScalar(it["status"])
		meta := uiclient.FormatScalar(it["metaLine"])
		tone := a.Runtime.Bundle.FieldTone("ChangeSetDto", "status", status)
		wid := "cs:" + csID
		focused := a.FocusedID == wid
		active := csID == activeID

		bg := ColorBgSurface
		if active {
			bg = ColorBgSubcard
		}
		if focused {
			bg = ColorCyanDim
		}
		a.Screen.FillRect(Rect{X: rect.X + 1, Y: curY, W: innerW, H: 2}, ' ', Style{FG: ColorText, BG: bg})
		prefix := "  "
		if active {
			prefix = "▸ "
		}
		a.Screen.DrawTextRaw(rect.X+1, curY, 2, prefix, Style{FG: ColorCyan, BG: bg, Bold: true})
		a.Screen.DrawText(rect.X+3, curY, innerW-3, csID, Style{FG: ColorText, BG: bg, Bold: active || focused})

		tFG, _, _ := ToneColors(tone)
		a.Screen.DrawText(rect.X+3, curY+1, innerW-3, status+" · "+meta, Style{FG: tFG, BG: bg})

		idCopy := csID
		idxCopy := i
		a.registerWidget(&SemanticWidget{
			ID: wid, Slot: "leftRail", Kind: "row", Role: "option", Label: csID,
			Tone: tone, Enabled: true, Focusable: true,
			Rect: Rect{X: rect.X + 1, Y: curY, W: innerW, H: 2},
			OnActivate: func() {
				a.SelectedChangeIdx = idxCopy
				_ = a.Runtime.Navigate("/composer/" + idCopy)
			},
		})
		curY += 3
	}

	// Bottom Pull from productive button.
	var pullBlk *uiclient.Block
	for i := range page.Blocks {
		if page.Blocks[i].Slot == "leftRail" && page.Blocks[i].OperationID == "pullFromProductive" {
			pullBlk = &page.Blocks[i]
			break
		}
	}
	if pullBlk != nil {
		lbl := tr.T(pullBlk.SubmitLabelKey)
		btnY := rect.Y + rect.H - 2
		bw := min(innerW, len([]rune(lbl))+4)
		bx := rect.X + 1 + max(0, (innerW-bw)/2)
		onSuccess := pullBlk.OnSuccess
		a.drawButton(bx, btnY, bw, lbl, "neutral", true, false, &SemanticWidget{
			ID: "btn:pullFromProductive", Slot: "leftRail", Kind: "button",
			OperationID: "pullFromProductive", Label: lbl,
			OnActivate: func() {
				a.RequestAction("pullFromProductive", nil, nil, onSuccess, "")
			},
		})
	}
}

// Custom Block #1: semantic-node-diff
func (a *TUIApp) renderSemanticNodeDiff(rect Rect, blk uiclient.Block, cs map[string]any) {
	const hookID = "semantic-node-diff"
	a.Screen.DrawBox(rect, hookID, Style{FG: ColorBorderLight, BG: ColorBgSurface}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)
	if cs == nil {
		a.Screen.DrawText(rect.X+2, rect.Y+2, rect.W-4, "No change set selected.", Style{FG: ColorTextMuted, BG: ColorBgSurface})
		return
	}

	ix := rect.X + 2
	iw := rect.W - 4
	curY := rect.Y + 1

	id := uiclient.FormatScalar(cs["id"])
	heading := fmt.Sprintf("Promote %s into concept-map", id)
	a.Screen.DrawText(ix, curY, iw, heading, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
	a.registerWidget(&SemanticWidget{
		ID: "hook:diff:heading", Slot: "main", Kind: "heading", HookID: hookID,
		Role: "heading", Label: heading,
		Rect: Rect{X: ix, Y: curY, W: min(len([]rune(heading)), iw), H: 1},
	})
	curY++

	meta := fmt.Sprintf("%s · test %s vs prod %s · fork %s",
		uiclient.FormatScalar(cs["reason"]),
		uiclient.FormatScalar(cs["testRevision"]),
		uiclient.FormatScalar(cs["productiveRevision"]),
		uiclient.FormatScalar(cs["forkRevision"]),
	)
	a.Screen.DrawText(ix, curY, iw, meta, Style{FG: ColorTextMuted, BG: ColorBgSurface})
	curY++

	colNodeW := iw * 26 / 100
	colTestW := iw * 46 / 100
	colProdW := iw - colNodeW - colTestW
	a.Screen.DrawText(ix, curY, colNodeW-1, "NODE", Style{FG: ColorTextDim, BG: ColorBgSurface, Bold: true})
	a.Screen.DrawText(ix+colNodeW, curY, colTestW-1, "TEST (TO PROMOTE)", Style{FG: ColorTextDim, BG: ColorBgSurface, Bold: true})
	a.Screen.DrawText(ix+colNodeW+colTestW, curY, colProdW, "PROD NOW", Style{FG: ColorTextDim, BG: ColorBgSurface, Bold: true})
	curY++
	a.Screen.DrawHLine(rect.X, curY, rect.W, '├', '─', '┤', Style{FG: ColorBorderLight, BG: ColorBgSurface})
	curY++

	nodes, _ := cs["nodes"].([]any)
	if len(nodes) == 0 {
		a.Screen.DrawText(ix, curY+1, iw, "No node changes in this change set.", Style{FG: ColorTextMuted, BG: ColorBgSurface})
		return
	}

	maxY := rect.Y + rect.H - 1
	for _, n := range nodes {
		if curY >= maxY {
			break
		}
		nm, _ := n.(map[string]any)
		nodeID := uiclient.FormatScalar(nm["nodeId"])
		removed := uiclient.FormatScalar(nm["removedLine"])
		added := uiclient.FormatScalar(nm["addedLine"])
		prodStatus := uiclient.FormatScalar(nm["productionStatus"])
		conflicted, _ := nm["conflicted"].(bool)
		resolution := uiclient.FormatScalar(nm["resolution"])

		a.Screen.DrawText(ix, curY, colNodeW-1, nodeID, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})

		statusFG := ColorTextMuted
		if conflicted && (resolution == "" || resolution == "UNRESOLVED") {
			statusFG = ColorWarning
		} else if resolution != "" && resolution != "UNRESOLVED" {
			statusFG = ColorSuccess
		}
		a.Screen.DrawText(ix+colNodeW+colTestW, curY, colProdW, prodStatus, Style{FG: statusFG, BG: ColorBgSurface, Bold: conflicted})

		if removed != "" && curY < maxY {
			a.Screen.DrawText(ix+colNodeW, curY, colTestW-1, "- "+removed, Style{FG: ColorDanger, BG: ColorBgSurface})
			curY++
		}
		if added != "" && curY < maxY {
			a.Screen.DrawText(ix+colNodeW, curY, colTestW-1, "+ "+added, Style{FG: ColorSuccess, BG: ColorBgSurface})
			curY++
		}
		if removed == "" && added == "" {
			curY++
		}

		if conflicted && curY+5 <= maxY {
			subH := min(6, maxY-curY)
			subRect := Rect{X: ix, Y: curY, W: iw, H: subH}
			subBorder := ColorWarning
			subTitle := "3-way conflict · " + nodeID
			if resolution != "" && resolution != "UNRESOLVED" {
				subBorder = ColorSuccess
				subTitle = "resolved · " + resolution
			}
			a.Screen.DrawBox(subRect, subTitle, Style{FG: subBorder, BG: ColorBgSubcard}, Style{FG: subBorder, BG: ColorBgSubcard, Bold: true}, ColorBgSubcard)

			boxGap := 1
			cellW := (iw - 2 - boxGap*2) / 3
			cY := subRect.Y + 1
			a.Screen.DrawText(ix+1, cY, cellW, fmt.Sprintf("FORK %s", uiclient.FormatScalar(cs["forkRevision"])), Style{FG: ColorTextDim, BG: ColorBgSubcard, Bold: true})
			a.Screen.DrawText(ix+1+cellW+boxGap, cY, cellW, fmt.Sprintf("TEST %s", uiclient.FormatScalar(cs["testRevision"])), Style{FG: ColorCyan, BG: ColorBgSubcard, Bold: true})
			a.Screen.DrawText(ix+1+(cellW+boxGap)*2, cY, cellW, fmt.Sprintf("PROD %s", uiclient.FormatScalar(cs["productiveRevision"])), Style{FG: ColorTextDim, BG: ColorBgSubcard, Bold: true})

			valLines := max(1, subH-4)
			a.Screen.DrawWrapped(ix+1, cY+1, cellW, valLines, uiclient.FormatScalar(nm["forkValue"]), Style{FG: ColorTextMuted, BG: ColorBgSubcard})
			a.Screen.DrawWrapped(ix+1+cellW+boxGap, cY+1, cellW, valLines, uiclient.FormatScalar(nm["testValue"]), Style{FG: ColorText, BG: ColorBgSubcard})
			a.Screen.DrawWrapped(ix+1+(cellW+boxGap)*2, cY+1, cellW, valLines, uiclient.FormatScalar(nm["productionValue"]), Style{FG: ColorTextMuted, BG: ColorBgSubcard})

			btnY := subRect.Y + subH - 2
			bx := ix + 1
			resActions := []struct {
				label string
				res   string
				tone  string
			}{
				{"Take test", "TAKE_TEST", "neutral"},
				{"Take production", "TAKE_PRODUCTION", "neutral"},
				{"Merge in test", "MERGE_IN_TEST", "primary"},
			}
			for _, ra := range resActions {
				active := resolution == ra.res
				filled := ra.res == "MERGE_IN_TEST" && !active
				resCopy := ra.res
				nID := nodeID
				bw := a.drawButton(bx, btnY, ix+iw-1-bx, ra.label, ra.tone, true, filled, &SemanticWidget{
					ID: "hook:diff:btn:" + ra.res, Slot: "main", Kind: "button",
					HookID: hookID, OperationID: "resolveChangeSetConflict", Label: ra.label,
					OnActivate: func() {
						_, _ = a.Runtime.ExecuteCustomAction(blk, "resolveConflict", map[string]any{
							"nodeId": nID, "resolution": resCopy,
						})
					},
				})
				bx += bw + 1
			}
			curY += subH
		}
	}
}

// Custom Block #2: concept-live-preview (with signature Cyan #22d3ee Test border)
func (a *TUIApp) renderConceptLivePreview(rect Rect, cs map[string]any) {
	const hookID = "concept-live-preview"
	a.Screen.DrawBox(rect, hookID, Style{FG: ColorBorder, BG: ColorBgSurface}, Style{FG: ColorTextMuted, BG: ColorBgSurface, Bold: true}, ColorBgSurface)
	if cs == nil || rect.H < 7 {
		return
	}

	ix := rect.X + 2
	iw := rect.W - 4
	heading := "Preview · test definitions over production data · concept:C08"
	a.Screen.DrawText(ix, rect.Y+1, iw, heading, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
	a.registerWidget(&SemanticWidget{
		ID: "hook:preview:heading", Slot: "main", Kind: "heading", HookID: hookID,
		Role: "heading", Label: heading,
		Rect: Rect{X: ix, Y: rect.Y + 1, W: min(len([]rune(heading)), iw), H: 1},
	})

	gap := 2
	halfW := (iw - gap) / 2
	cardY := rect.Y + 2
	cardH := rect.H - 3
	isPromoted := uiclient.FormatScalar(cs["status"]) == "PROMOTED"

	prodTitle := fmt.Sprintf("Production %s", uiclient.FormatScalar(cs["productiveRevision"]))
	testTitle := fmt.Sprintf("Test %s · after promotion", uiclient.FormatScalar(cs["testRevision"]))

	a.drawPreviewCard(Rect{X: ix, Y: cardY, W: halfW, H: cardH}, prodTitle, ColorBorderLight, ColorBgSubcard, isPromoted)
	a.drawPreviewCard(Rect{X: ix + halfW + gap, Y: cardY, W: iw - halfW - gap, H: cardH}, testTitle, ColorCyan, ColorCyanDim, true)
}

func (a *TUIApp) drawPreviewCard(r Rect, title string, border, bg RGB, toneChips bool) {
	a.Screen.DrawBox(r, title, Style{FG: border, BG: bg, Bold: border == ColorCyan}, Style{FG: border, BG: bg, Bold: true}, bg)
	if r.H < 4 {
		return
	}
	a.Screen.DrawText(r.X+2, r.Y+1, r.W-4, "concept · C08", Style{FG: ColorTextDim, BG: bg})
	a.Screen.DrawText(r.X+2, r.Y+2, r.W-4, "Graph as the only truth", Style{FG: ColorText, BG: bg, Bold: true})
	chipY := r.Y + 3
	if r.H >= 6 {
		a.Screen.DrawText(r.X+2, r.Y+3, r.W-4, "The store holds every promise.", Style{FG: ColorTextMuted, BG: bg})
		chipY = r.Y + 4
	}
	if chipY < r.Y+r.H-1 {
		t1, t2 := "neutral", "neutral"
		if toneChips {
			t1, t2 = "success", "info"
		}
		cx := r.X + 2
		cx += a.Screen.DrawBadge(cx, chipY, r.X+r.W-2-cx, "accepted", t1, bg) + 1
		if cx < r.X+r.W-5 {
			cx += a.Screen.DrawBadge(cx, chipY, r.X+r.W-2-cx, "core", t2, bg) + 1
		}
		if cx < r.X+r.W-10 {
			a.Screen.DrawBadge(cx, chipY, r.X+r.W-2-cx, "north star", "neutral", bg)
		}
	}
}

func (a *TUIApp) renderComposerRightGate(cs map[string]any, rect Rect) {
	tr := a.Runtime.Translator
	a.Screen.DrawBox(rect, tr.T("composer.gate.title"), Style{FG: ColorBorder, BG: ColorBgSurface}, Style{FG: ColorTextMuted, BG: ColorBgSurface, Bold: true}, ColorBgSurface)
	if cs == nil {
		return
	}
	ix := rect.X + 1
	iw := rect.W - 2
	curY := rect.Y + 1

	checks, _ := cs["gateChecks"].([]any)
	for _, c := range checks {
		if curY+2 >= rect.Y+rect.H-7 {
			break
		}
		cm, _ := c.(map[string]any)
		label := uiclient.FormatScalar(cm["label"])
		verdict := uiclient.FormatScalar(cm["verdict"])
		detail := uiclient.FormatScalar(cm["detail"])
		tone := a.Runtime.Bundle.FieldTone("GateCheckDto", "verdict", verdict)
		fg, _, _ := ToneColors(tone)

		a.Screen.DrawText(ix, curY, iw, label, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
		curY++
		bw := a.Screen.DrawBadge(ix, curY, iw, verdict, tone, ColorBgSurface)
		a.Screen.DrawText(ix+bw+1, curY, max(0, iw-bw-1), detail, Style{FG: fg, BG: ColorBgSurface})
		curY += 2
	}

	if curY < rect.Y+rect.H-3 {
		a.Screen.DrawHLine(rect.X, curY, rect.W, '├', '─', '┤', Style{FG: ColorBorder, BG: ColorBgSurface})
		curY++
		a.Screen.DrawText(ix, curY, iw, tr.T("composer.gate.receiptTitle"), Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true})
		curY++
		receiptFields := []struct {
			key   string
			label string
		}{
			{"forkRevision", tr.T("composer.field.basis")},
			{"writeSummary", tr.T("composer.field.writeSummary")},
			{"unchangedNodes", tr.T("composer.field.unchanged")},
			{"promotionKey", tr.T("composer.field.promotionKey")},
		}
		for _, rf := range receiptFields {
			if curY+1 >= rect.Y+rect.H {
				break
			}
			val := uiclient.FormatScalar(cs[rf.key])
			a.Screen.DrawText(ix, curY, iw, rf.label, Style{FG: ColorTextDim, BG: ColorBgSurface})
			a.Screen.DrawText(ix, curY+1, iw, val, Style{FG: ColorText, BG: ColorBgSurface})
			curY += 2
		}
	}
}

// Custom Block #3: promotion-lineage-bar
func (a *TUIApp) renderPromotionLineageBar(rect Rect, cs map[string]any) {
	const hookID = "promotion-lineage-bar"
	a.Screen.DrawBox(rect, "Promotion lineage", Style{FG: ColorBorder, BG: ColorBgSurface}, Style{FG: ColorTextMuted, BG: ColorBgSurface, Bold: true}, ColorBgSurface)
	a.registerWidget(&SemanticWidget{
		ID: "hook:lineage:region", Slot: "footer", Kind: "region", HookID: hookID,
		Role: "region", Label: "Promotion lineage", IsContainer: true, Rect: rect,
	})
	if cs == nil || rect.H < 4 {
		return
	}

	midW := 28
	nodeW := max(20, (rect.W-4-midW-2)/2)
	testBox := Rect{X: rect.X + 2, Y: rect.Y + 1, W: nodeW, H: rect.H - 2}
	prodBox := Rect{X: rect.X + rect.W - 2 - nodeW, Y: rect.Y + 1, W: nodeW, H: rect.H - 2}
	midX := testBox.X + testBox.W + 1

	a.Screen.DrawBox(testBox, "Test", Style{FG: ColorCyan, BG: ColorCyanDim, Bold: true}, Style{FG: ColorCyan, BG: ColorCyanDim, Bold: true}, ColorCyanDim)
	a.Screen.DrawText(testBox.X+2, testBox.Y+1, testBox.W-4, uiclient.FormatScalar(cs["testTarget"])+" · defs, prod data", Style{FG: ColorCyan, BG: ColorCyanDim, Bold: true})

	a.Screen.DrawTextCenter(midX, rect.Y+1, midW, "Judge → Promote", Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true})
	a.Screen.DrawTextCenter(midX, rect.Y+2, midW, "────────────────────▶", Style{FG: ColorCyan, BG: ColorBgSurface})
	a.Screen.DrawTextCenter(midX, rect.Y+3, midW, "one guarded commit", Style{FG: ColorTextMuted, BG: ColorBgSurface})

	prodBorder := ColorBorderLight
	prodBG := ColorBgSubcard
	prodFG := ColorText
	if uiclient.FormatScalar(cs["status"]) == "PROMOTED" {
		prodBorder = ColorSuccess
		prodBG = ColorSuccessBg
		prodFG = ColorSuccess
	}
	a.Screen.DrawBox(prodBox, "Productive", Style{FG: prodBorder, BG: prodBG}, Style{FG: prodFG, BG: prodBG, Bold: true}, prodBG)
	a.Screen.DrawText(prodBox.X+2, prodBox.Y+1, prodBox.W-4, uiclient.FormatScalar(cs["productiveTarget"])+" · live redraw", Style{FG: prodFG, BG: prodBG, Bold: true})
}
