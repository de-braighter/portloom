//go:build windows

package win32kit

import (
	"fmt"

	"golang.org/x/sys/windows"
	"portloom.dev/portloom-win32/pkg/uiclient"
)

func (w *AppWindow) renderComposerCustomBlock(surface windows.Handle, x, y, width int, blk uiclient.Block) int {
	raw := w.Runtime.PageData["activeChange"]
	cs, ok := raw.(map[string]any)
	if !ok {
		return y
	}
	switch blk.CustomHook {
	case "semantic-node-diff":
		return w.renderSemanticNodeDiff(surface, x, y, width, blk, cs)
	case "concept-live-preview":
		return w.renderConceptLivePreview(surface, x, y, width, cs)
	case "promotion-lineage-bar":
		return w.renderPromotionLineageBar(surface, x, y, width, cs)
	default:
		idx := w.addDecor(surface, x, y, width, w.S(56), ColorBgSurface, ColorBorder, 1, w.S(10))
		_, h := w.addSingleLineLabel(surface, x+w.S(16), y+w.S(16), width-w.S(32), "Custom hook: "+blk.CustomHook, w.fontBody, ColorTextMuted, ColorBgSurface, nil)
		return w.finishDecor(surface, idx, x, y, width, y+w.S(16)+h, w.S(16)) + w.S(12)
	}
}

// Custom Block #1: Flat-canvas Portloom Studio 3-Way Semantic Node Diff + inline conflict resolver.
func (w *AppWindow) renderSemanticNodeDiff(surface windows.Handle, x, y, width int, blk uiclient.Block, cs map[string]any) int {
	const hookID = "semantic-node-diff"
	nodes, _ := cs["nodes"].([]any)
	pad := w.S(16)
	innerW := width - pad*2

	cardIdx := w.addDecor(surface, x, y, width, w.S(200), ColorBgSurface, ColorBorder, 1, w.S(10))

	curY := y + w.S(14)
	id := uiclient.FormatScalar(cs["id"])
	heading := fmt.Sprintf("Promote %s into concept-map", id)
	_, hh := w.addWrappedLabel(surface, x+pad, curY, innerW, heading, w.fontH2, ColorText, ColorBgSurface, &SemanticControl{
		Kind: "heading", HookID: hookID, AriaRole: "heading", AccessibleName: heading,
	})
	curY += hh + w.S(4)

	meta := fmt.Sprintf("%s  ·  test revision %s against production %s  ·  fork %s",
		uiclient.FormatScalar(cs["reason"]),
		uiclient.FormatScalar(cs["testRevision"]),
		uiclient.FormatScalar(cs["productiveRevision"]),
		uiclient.FormatScalar(cs["forkRevision"]),
	)
	_, mh := w.addWrappedLabel(surface, x+pad, curY, innerW, meta, w.fontSmall, ColorTextMuted, ColorBgSurface, nil)
	curY += mh + w.S(12)

	colGap := w.S(12)
	colNodeW := (innerW - colGap*2) * 26 / 100
	colTestW := (innerW - colGap*2) * 48 / 100
	colProdW := (innerW - colGap*2) - colNodeW - colTestW
	xNode := x + pad
	xTest := xNode + colNodeW + colGap
	xProd := xTest + colTestW + colGap

	_, th := w.addSingleLineLabel(surface, xNode, curY, colNodeW, "NODE", w.fontSmallBold, ColorTextDim, ColorBgSurface, nil)
	w.addSingleLineLabel(surface, xTest, curY, colTestW, "TEST (TO PROMOTE)", w.fontSmallBold, ColorTextDim, ColorBgSurface, nil)
	w.addSingleLineLabel(surface, xProd, curY, colProdW, "PRODUCTION NOW", w.fontSmallBold, ColorTextDim, ColorBgSurface, nil)
	curY += th + w.S(8)

	if len(nodes) == 0 {
		w.addDivider(surface, x+pad, curY, innerW)
		curY += w.S(12)
		_, eh := w.addSingleLineLabel(surface, x+pad, curY, innerW, "No node changes in this change set.", w.fontSmall, ColorTextMuted, ColorBgSurface, nil)
		curY += eh
		return w.finishDecor(surface, cardIdx, x, y, width, curY, pad) + w.S(14)
	}

	for _, n := range nodes {
		nm, _ := n.(map[string]any)
		nodeID := uiclient.FormatScalar(nm["nodeId"])
		nodeKind := uiclient.FormatScalar(nm["nodeKind"])
		removed := uiclient.FormatScalar(nm["removedLine"])
		added := uiclient.FormatScalar(nm["addedLine"])
		summary := uiclient.FormatScalar(nm["testSummary"])
		prodStatus := uiclient.FormatScalar(nm["productionStatus"])
		conflicted, _ := nm["conflicted"].(bool)
		resolution := uiclient.FormatScalar(nm["resolution"])

		w.addDivider(surface, x+pad, curY, innerW)
		curY += w.S(10)

		leftY := curY
		_, h1 := w.addWrappedLabel(surface, xNode, leftY, colNodeW, nodeID, w.fontBodyBold, ColorText, ColorBgSurface, nil)
		leftY += h1 + w.S(2)
		_, h2 := w.addSingleLineLabel(surface, xNode, leftY, colNodeW, nodeKind, w.fontSmall, ColorTextDim, ColorBgSurface, nil)
		leftY += h2

		midY := curY
		if removed != "" {
			_, rh := w.addWrappedLabel(surface, xTest, midY, colTestW, "- "+removed, w.fontMono, ColorDanger, ColorBgSurface, nil)
			midY += rh + w.S(2)
		}
		if added != "" {
			_, ah := w.addWrappedLabel(surface, xTest, midY, colTestW, "+ "+added, w.fontMono, ColorSuccess, ColorBgSurface, nil)
			midY += ah + w.S(2)
		}
		_, sh := w.addWrappedLabel(surface, xTest, midY, colTestW, summary, w.fontSmall, ColorTextMuted, ColorBgSurface, nil)
		midY += sh

		statusColor := ColorTextMuted
		if conflicted && (resolution == "" || resolution == "UNRESOLVED") {
			statusColor = ColorWarning
		} else if resolution != "" && resolution != "UNRESOLVED" {
			statusColor = ColorSuccess
		}
		_, ph := w.addWrappedLabel(surface, xProd, curY, colProdW, prodStatus, w.fontSmallBold, statusColor, ColorBgSurface, nil)
		rightY := curY + ph

		curY = max(leftY, max(midY, rightY)) + w.S(10)

		if conflicted {
			subPad := w.S(12)
			subX := x + pad
			boxW := innerW
			subBorder := ColorWarning
			if resolution != "" && resolution != "UNRESOLVED" {
				subBorder = ColorSuccess
			}
			subIdx := w.addDecor(surface, subX, curY, boxW, w.S(140), ColorBgSubcard, subBorder, 1, w.S(8))

			cellGap := w.S(10)
			cellW := (boxW - subPad*2 - cellGap*2) / 3
			forkText := uiclient.FormatScalar(nm["forkValue"])
			testText := uiclient.FormatScalar(nm["testValue"])
			prodText := uiclient.FormatScalar(nm["productionValue"])

			codeTextW := max(w.S(40), cellW-w.S(20))
			codeH := max(
				w.measureWrapped(w.fontMono, forkText, codeTextW),
				max(
					w.measureWrapped(w.fontMono, testText, codeTextW),
					w.measureWrapped(w.fontMono, prodText, codeTextW),
				),
			) + w.S(34)

			codeY := curY + subPad
			w.renderCodeBox(surface, subX+subPad, codeY, cellW, codeH, fmt.Sprintf("FORK %s", uiclient.FormatScalar(cs["forkRevision"])), forkText)
			w.renderCodeBox(surface, subX+subPad+cellW+cellGap, codeY, cellW, codeH, fmt.Sprintf("TEST %s", uiclient.FormatScalar(cs["testRevision"])), testText)
			w.renderCodeBox(surface, subX+subPad+(cellW+cellGap)*2, codeY, cellW, codeH, fmt.Sprintf("PRODUCTION %s", uiclient.FormatScalar(cs["productiveRevision"])), prodText)

			btnY := codeY + codeH + w.S(10)
			btnH := w.S(30)
			actions := []struct {
				label string
				res   string
				tone  string
			}{
				{"Take test", "TAKE_TEST", "neutral"},
				{"Take production", "TAKE_PRODUCTION", "neutral"},
				{"Merge in test", "MERGE_IN_TEST", "primary"},
			}
			btnX := subX + subPad
			for _, act := range actions {
				bw := w.buttonWidth(w.fontSmallBold, act.label, 104)
				if btnX+bw > subX+boxW-subPad && btnX > subX+subPad {
					btnX = subX + subPad
					btnY += btnH + w.S(8)
				}
				active := resolution == act.res
				resVal := act.res
				nID := nodeID
				w.addButton(surface, btnX, btnY, bw, btnH, act.label, buttonStyle{
					tone: act.tone, active: active, filled: act.res == "MERGE_IN_TEST" && !active,
					font: w.fontSmallBold, parentBg: ColorBgSubcard,
				}, &SemanticControl{
					Kind: "button", HookID: hookID, OperationID: "resolveChangeSetConflict",
					AriaRole: "button", AccessibleName: act.label, Tone: act.tone,
				}, func() {
					_, _ = w.Runtime.ExecuteCustomAction(blk, "resolveConflict", map[string]any{
						"nodeId": nID, "resolution": resVal,
					})
					w.scheduleRebuild()
				})
				btnX += bw + w.S(8)
			}

			subBottom := btnY + btnH
			if resolution != "" && resolution != "UNRESOLVED" {
				chipText := "resolved · " + resolution
				tw, _ := w.measureSingle(w.fontSmallBold, chipText)
				chipW := tw + w.S(24)
				chipX := subX + boxW - subPad - chipW
				chipY := btnY + w.S(3)
				if chipX < btnX+w.S(8) {
					chipX = subX + subPad
					chipY = btnY + btnH + w.S(8)
				}
				_, _, chipH := w.addBadge(surface, chipX, chipY, chipText, "success", "resolution", ColorBgSubcard)
				subBottom = max(subBottom, chipY+chipH)
			}
			curY = w.finishDecor(surface, subIdx, subX, curY, boxW, subBottom, subPad) + w.S(10)
		}
	}

	return w.finishDecor(surface, cardIdx, x, y, width, curY, w.S(12)) + w.S(14)
}

func (w *AppWindow) renderCodeBox(surface windows.Handle, x, y, width, height int, title, body string) {
	w.addDecor(surface, x, y, width, height, ColorBgInput, ColorBorder, 1, w.S(6))
	pad := w.S(10)
	_, th := w.addSingleLineLabel(surface, x+pad, y+w.S(7), width-pad*2, title, w.fontSmallBold, ColorTextDim, ColorBgInput, nil)
	w.addWrappedLabel(surface, x+pad, y+w.S(7)+th+w.S(3), width-pad*2, body, w.fontMono, ColorText, ColorBgInput, nil)
}

// Custom Block #2: Side-by-side live preview of concept:C08 with signature Cyan #22d3ee border on Test.
func (w *AppWindow) renderConceptLivePreview(surface windows.Handle, x, y, width int, cs map[string]any) int {
	const hookID = "concept-live-preview"
	pad := w.S(16)
	innerW := width - pad*2

	cardIdx := w.addDecor(surface, x, y, width, w.S(210), ColorBgSurface, ColorBorder, 1, w.S(10))

	curY := y + w.S(14)
	heading := "Preview · test definitions over production data · concept:C08"
	_, hh := w.addWrappedLabel(surface, x+pad, curY, innerW, heading, w.fontBodyBold, ColorText, ColorBgSurface, &SemanticControl{
		Kind: "heading", HookID: hookID, AriaRole: "heading", AccessibleName: heading,
	})
	curY += hh + w.S(10)
	w.addDivider(surface, x+pad, curY, innerW)
	curY += w.S(12)

	colGap := w.S(16)
	halfW := (innerW - colGap) / 2
	isPromoted := uiclient.FormatScalar(cs["status"]) == "PROMOTED"

	prodTitle := fmt.Sprintf("Production %s", uiclient.FormatScalar(cs["productiveRevision"]))
	testTitle := fmt.Sprintf("Test %s · after promotion", uiclient.FormatScalar(cs["testRevision"]))
	_, capH1 := w.addSingleLineLabel(surface, x+pad, curY, halfW, prodTitle, w.fontSmall, ColorTextMuted, ColorBgSurface, nil)
	_, capH2 := w.addSingleLineLabel(surface, x+pad+halfW+colGap, curY, halfW, testTitle, w.fontSmallBold, ColorCyan, ColorBgSurface, nil)
	curY += max(capH1, capH2) + w.S(6)

	leftX := x + pad
	rightX := x + pad + halfW + colGap
	leftIdx := w.addDecor(surface, leftX, curY, halfW, w.S(120), ColorBgSubcard, ColorBorder, 1, w.S(8))
	rightIdx := w.addDecor(surface, rightX, curY, halfW, w.S(120), ColorCyanDim, ColorCyan, 2, w.S(8))

	leftBottom := w.populateConceptCardBody(surface, leftX, curY, halfW, ColorBgSubcard, isPromoted)
	rightBottom := w.populateConceptCardBody(surface, rightX, curY, halfW, ColorCyanDim, true)

	sharedBottom := max(leftBottom, rightBottom)
	w.finishDecor(surface, leftIdx, leftX, curY, halfW, sharedBottom, w.S(14))
	curY = w.finishDecor(surface, rightIdx, rightX, curY, halfW, sharedBottom, w.S(14))

	return w.finishDecor(surface, cardIdx, x, y, width, curY, pad) + w.S(14)
}

func (w *AppWindow) populateConceptCardBody(surface windows.Handle, cardX, cardY, width int, bg uint32, toneChips bool) int {
	pad := w.S(14)
	innerW := width - pad*2
	cy := cardY + w.S(12)

	_, h1 := w.addSingleLineLabel(surface, cardX+pad, cy, innerW, "concept · C08", w.fontMono, ColorTextDim, bg, nil)
	cy += h1 + w.S(4)
	_, h2 := w.addWrappedLabel(surface, cardX+pad, cy, innerW, "Graph as the only truth", w.fontBodyBold, ColorText, bg, nil)
	cy += h2 + w.S(4)
	_, h3 := w.addWrappedLabel(surface, cardX+pad, cy, innerW, "The store holds every promise; files are views.", w.fontSmall, ColorTextMuted, bg, nil)
	cy += h3 + w.S(10)

	chips := []struct {
		label string
		tone  string
		field string
	}{
		{"accepted", "neutral", "chip_accepted"},
		{"core", "neutral", "chip_core"},
		{"north star", "neutral", "chip_north"},
	}
	if toneChips {
		chips[0].tone = "success"
		chips[1].tone = "info"
	}

	cx := cardX + pad
	rowBottom := cy
	for _, ch := range chips {
		tw, _ := w.measureSingle(w.fontSmallBold, ch.label)
		estW := max(w.S(52), tw+w.S(22))
		if cx+estW > cardX+width-pad && cx > cardX+pad {
			cx = cardX + pad
			cy = rowBottom + w.S(6)
		}
		_, bw, bh := w.addBadge(surface, cx, cy, ch.label, ch.tone, ch.field, bg)
		cx += bw + w.S(8)
		rowBottom = max(rowBottom, cy+bh)
	}
	return rowBottom
}

// Custom Block #3: Bottom promotion lineage pipeline card (direct top-level region panel).
func (w *AppWindow) renderPromotionLineageBar(parent windows.Handle, x, y, width int, cs map[string]any) int {
	const hookID = "promotion-lineage-bar"
	pad := w.S(12)
	h := w.S(96)
	st := panelStyle{
		fillColor: ColorBgSurface, borderColor: ColorBorder, borderWidth: 1, radius: int32(w.S(10)), parentBg: ColorBgCanvas,
	}
	var bar windows.Handle
	meta := &SemanticControl{
		Kind: "custom", HookID: hookID, AriaRole: "region", AccessibleName: "Promotion lineage",
	}
	if parent == w.hwnd {
		bar = w.addRootPanel(x, y, width, h, st, meta)
	} else {
		bar = w.addPanel(parent, x, y, width, h, st, meta)
	}

	midW := w.S(184)
	nodeW := max(w.S(140), (width-pad*2-midW-w.S(16))/2)
	nodeH := h - pad*2

	w.addDecor(bar, pad, pad, nodeW, nodeH, ColorCyanDim, ColorCyan, 2, w.S(8))
	w.populateLineageNode(bar, pad, pad, nodeW, ColorCyanDim, "Test", uiclient.FormatScalar(cs["testTarget"]), ColorCyan, "definitions here, data read from production")

	midX := pad + nodeW + w.S(8)
	midBox := w.addPanel(bar, midX, pad, midW, nodeH, panelStyle{
		fillColor: ColorBgSurface, borderWidth: 0,
		drawText: true, textFont: w.fontSmallBold, textColor: ColorCyan,
		textFlags: DT_CENTER | DT_NOPREFIX,
		padX:      int32(w.S(4)), padY: int32(w.S(10)),
	}, nil)
	SetWindowText(midBox, "Judge → Promote\n──────────────▶\none guarded commit")

	prodX := midX + midW + w.S(8)
	w.addDecor(bar, prodX, pad, nodeW, nodeH, ColorBgSubcard, ColorBorderLight, 1, w.S(8))
	w.populateLineageNode(bar, prodX, pad, nodeW, ColorBgSubcard, "Productive", uiclient.FormatScalar(cs["productiveTarget"]), ColorText, "pages redraw live on promotion")

	return y + h
}

func (w *AppWindow) populateLineageNode(surface windows.Handle, boxX, boxY, nodeW int, bg uint32, title, target string, targetColor uint32, desc string) {
	padX := w.S(14)
	innerW := nodeW - padX*2
	ny := boxY + w.S(7)
	_, h1 := w.addSingleLineLabel(surface, boxX+padX, ny, innerW, title, w.fontBodyBold, ColorText, bg, nil)
	ny += h1 + w.S(1)
	_, h2 := w.addSingleLineLabel(surface, boxX+padX, ny, innerW, target, w.fontMono, targetColor, bg, nil)
	ny += h2 + w.S(1)
	w.addSingleLineLabel(surface, boxX+padX, ny, innerW, desc, w.fontSmall, ColorTextMuted, bg, nil)
}
