package tuikit

import (
	"fmt"
	"strings"

	"portloom.dev/portloom-tui/pkg/uiclient"
)

func (a *TUIApp) renderAccessDenied(w, h int) {
	bw := min(68, max(32, w-8))
	bh := 8
	bx := (w - bw) / 2
	by := max(4, (h-bh)/2-1)
	box := Rect{X: bx, Y: by, W: bw, H: bh}
	a.Screen.DrawBox(box, "Access Denied", Style{FG: ColorDanger, BG: ColorDangerBg}, Style{FG: ColorDanger, BG: ColorDangerBg, Bold: true}, ColorDangerBg)
	a.Screen.DrawWrapped(bx+3, by+2, bw-6, 2, a.Runtime.ErrorBanner, Style{FG: ColorDanger, BG: ColorDangerBg, Bold: true})
	a.registerWidget(&SemanticWidget{
		ID: "access:denied", Kind: "callout", Role: "alert", Label: a.Runtime.ErrorBanner,
		Tone: "danger", Rect: Rect{X: bx + 3, Y: by + 2, W: bw - 6, H: 1},
	})
	a.drawButton(bx+3, by+5, 22, "Back to Orders", "primary", true, false, &SemanticWidget{
		ID: "access:back", Kind: "button", Label: "Back to Orders",
		OnActivate: func() { _ = a.Runtime.Navigate(a.Runtime.Bundle.UI.DefaultRoute) },
	})
}

// Shell #1: split-showcase (/login)
func (a *TUIApp) renderSplitShowcase(page uiclient.PageDefinition, w, h int) {
	tr := a.Runtime.Translator
	topY := 1
	bodyH := max(18, h-4)
	gap := 2
	leftW := (w - 4 - gap) * 54 / 100
	rightW := (w - 4 - gap) - leftW

	// Showcase left panel.
	leftBox := Rect{X: 2, Y: topY, W: leftW, H: bodyH}
	a.Screen.DrawBox(leftBox, "◆ PORTLOOM", Style{FG: ColorCyan, BG: ColorBgSurface}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	ly := topY + 2
	for _, blk := range page.Blocks {
		if blk.Slot != "showcase" || !a.Runtime.BlockVisible(blk) {
			continue
		}
		if blk.Variant == "hero" {
			title := tr.T(blk.TitleKey)
			a.Screen.DrawText(leftBox.X+3, ly, leftBox.W-6, title, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
			a.registerWidget(&SemanticWidget{
				ID: "hero:" + blk.TitleKey, Slot: "showcase", Kind: "heading", Role: "heading", Label: title,
				Rect: Rect{X: leftBox.X + 3, Y: ly, W: min(len([]rune(title)), leftBox.W-6), H: 1},
			})
			ly += 1
			if blk.SubtitleKey != "" {
				sub := tr.T(blk.SubtitleKey)
				lines := a.Screen.DrawWrapped(leftBox.X+3, ly, leftBox.W-6, 2, sub, Style{FG: ColorCyan, BG: ColorBgSurface})
				ly += lines + 1
			}
			a.Screen.DrawHLine(leftBox.X+2, ly, leftBox.W-4, '─', '─', '─', Style{FG: ColorBorder, BG: ColorBgSurface})
			ly += 2
		} else if blk.Variant == "prose" && blk.MarkdownRef != "" {
			md := a.Runtime.Bundle.Markdown[blk.MarkdownRef]
			ly = a.drawMarkdown(leftBox.X+3, ly, leftBox.W-6, leftBox.Y+leftBox.H-ly-1, md, ColorBgSurface, "showcase")
		}
	}

	// Main right panel (maintenance callout + inline form + links).
	rightBox := Rect{X: 2 + leftW + gap, Y: topY, W: rightW, H: bodyH}
	a.Screen.DrawBox(rightBox, tr.T(page.TitleKey), Style{FG: ColorBorderLight, BG: ColorBgSurface}, Style{FG: ColorText, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	// Locale toggle inside top-right corner of login card so users can switch EN/DE anonymously.
	locLabel := strings.ToUpper(tr.Locale())
	locText := "[" + locLabel + "]"
	locX := rightBox.X + rightBox.W - 2 - len([]rune(locText))
	locSt := Style{FG: ColorCyan, BG: ColorCyanDim, Bold: true}
	if a.FocusedID == "chrome:locale" {
		locSt = Style{FG: ColorTextInverse, BG: ColorCyan, Bold: true}
	}
	a.Screen.DrawTextRaw(locX, rightBox.Y, len([]rune(locText)), locText, locSt)
	a.registerWidget(&SemanticWidget{
		ID: "chrome:locale", Kind: "button", Role: "button", Label: locLabel,
		Enabled: true, Focusable: true, Rect: Rect{X: locX, Y: rightBox.Y, W: len([]rune(locText)), H: 1},
		OnActivate: func() {
			if tr.Locale() == "en" {
				tr.SetLocale("de")
			} else {
				tr.SetLocale("en")
			}
		},
	})

	ry := topY + 2
	innerX := rightBox.X + 3
	innerW := rightBox.W - 6
	for _, blk := range page.Blocks {
		if blk.Slot != "main" || !a.Runtime.BlockVisible(blk) {
			continue
		}
		switch blk.Kind {
		case "content":
			if blk.Variant == "callout" {
				txt := tr.T(blk.TextKey)
				if blk.TextTemplate != "" {
					txt = uiclient.InterpolateTemplate(blk.TextTemplate, a.Runtime.Scope(nil))
				}
				fg, bg, border := ToneColors(blk.Tone)
				lines := WrapText(txt, innerW-4)
				ch := len(lines) + 2
				cBox := Rect{X: innerX, Y: ry, W: innerW, H: ch}
				a.Screen.DrawBox(cBox, "", Style{FG: border, BG: bg}, Style{FG: fg, BG: bg}, bg)
				for i, l := range lines {
					a.Screen.DrawText(innerX+2, ry+1+i, innerW-4, l, Style{FG: fg, BG: bg, Bold: blk.Tone == "warning"})
				}
				a.registerWidget(&SemanticWidget{
					ID: "callout:" + blk.TextKey + blk.Tone, Slot: "main", Kind: "callout", Role: "status",
					Label: txt, Tone: blk.Tone, Rect: cBox,
				})
				ry += ch + 1
			} else if blk.Variant == "links" {
				ry += 1
				for li, lnk := range blk.Links {
					lbl := tr.T(lnk.LabelKey)
					id := fmt.Sprintf("link:%d:%s", li, lnk.To)
					st := Style{FG: ColorCyan, BG: ColorBgSurface, Underline: true}
					if a.FocusedID == id {
						st = Style{FG: ColorTextInverse, BG: ColorCyan, Bold: true}
					}
					text := "→ " + lbl
					a.Screen.DrawText(innerX, ry, innerW, text, st)
					to := lnk.To
					a.registerWidget(&SemanticWidget{
						ID: id, Slot: "main", Kind: "link", Role: "link", Label: lbl,
						Enabled: true, Focusable: true, Rect: Rect{X: innerX, Y: ry, W: min(len([]rune(text)), innerW), H: 1},
						OnActivate: func() { _ = a.Runtime.Navigate(to) },
					})
					ry += 2
				}
			}
		case "act":
			if blk.Variant == "inline" {
				ry = a.renderInlineForm(innerX, ry, innerW, blk, false)
			}
		}
	}
}

// Shell #2: public-content (/help)
func (a *TUIApp) renderPublicContent(page uiclient.PageDefinition, w, h int) {
	a.renderNavBar(w)
	tr := a.Runtime.Translator
	topY := 3
	bodyH := max(14, h-5)
	gap := 2
	leftW := (w - 2 - gap) * 60 / 100
	rightW := (w - 2 - gap) - leftW

	leftBox := Rect{X: 1, Y: topY, W: leftW, H: bodyH}
	rightBox := Rect{X: 1 + leftW + gap, Y: topY, W: rightW, H: bodyH}
	a.Screen.DrawBox(leftBox, tr.T(page.TitleKey), Style{FG: ColorBorder, BG: ColorBgSurface}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)
	a.Screen.DrawBox(rightBox, tr.T("help.contactForm.title"), Style{FG: ColorBorderLight, BG: ColorBgSurface}, Style{FG: ColorText, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	ly := topY + 1
	ry := topY + 2
	for _, blk := range page.Blocks {
		if !a.Runtime.BlockVisible(blk) {
			continue
		}
		switch blk.Kind {
		case "content":
			switch blk.Variant {
			case "hero":
				title := tr.T(blk.TitleKey)
				a.Screen.DrawText(leftBox.X+2, ly, leftBox.W-4, title, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
				a.registerWidget(&SemanticWidget{
					ID: "hero:" + blk.TitleKey, Kind: "heading", Role: "heading", Label: title,
					Rect: Rect{X: leftBox.X + 2, Y: ly, W: min(len([]rune(title)), leftBox.W-4), H: 1},
				})
				ly++
				if blk.SubtitleKey != "" {
					lines := a.Screen.DrawWrapped(leftBox.X+2, ly, leftBox.W-4, 2, tr.T(blk.SubtitleKey), Style{FG: ColorCyan, BG: ColorBgSurface})
					ly += lines + 1
				}
			case "prose", "faq":
				md := a.Runtime.Bundle.Markdown[blk.MarkdownRef]
				if blk.Variant == "faq" && ly < leftBox.Y+leftBox.H-2 {
					a.Screen.DrawHLine(leftBox.X+2, ly, leftBox.W-4, '─', '─', '─', Style{FG: ColorBorder, BG: ColorBgSurface})
					ly++
				}
				ly = a.drawMarkdown(leftBox.X+2, ly, leftBox.W-4, leftBox.Y+leftBox.H-ly-1, md, ColorBgSurface, "main")
			case "links":
				ry += 1
				for li, lnk := range blk.Links {
					lbl := tr.T(lnk.LabelKey)
					id := fmt.Sprintf("help:link:%d", li)
					st := Style{FG: ColorCyan, BG: ColorBgSurface, Underline: true}
					if a.FocusedID == id {
						st = Style{FG: ColorTextInverse, BG: ColorCyan, Bold: true}
					}
					text := "→ " + lbl
					a.Screen.DrawText(rightBox.X+2, ry, rightBox.W-4, text, st)
					to := lnk.To
					a.registerWidget(&SemanticWidget{
						ID: id, Kind: "link", Role: "link", Label: lbl,
						Enabled: true, Focusable: true, Rect: Rect{X: rightBox.X + 2, Y: ry, W: min(len([]rune(text)), rightBox.W-4), H: 1},
						OnActivate: func() { _ = a.Runtime.Navigate(to) },
					})
					ry += 2
				}
			}
		case "act":
			if blk.Variant == "inline" {
				ry = a.renderInlineForm(rightBox.X+2, ry, rightBox.W-4, blk, false)
			}
		}
	}
}

func (a *TUIApp) renderInlineForm(x, y, w int, blk uiclient.Block, modalLayer bool) int {
	tr := a.Runtime.Translator
	if blk.TitleKey != "" {
		heading := tr.T(blk.TitleKey)
		a.Screen.DrawText(x, y, w, heading, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
		a.registerWidget(&SemanticWidget{
			ID: "form:title:" + blk.OperationID, Slot: blk.Slot, Kind: "heading", Role: "heading",
			Label: heading, ModalLayer: modalLayer,
			Rect: Rect{X: x, Y: y, W: min(len([]rune(heading)), w), H: 1},
		})
		y += 2
	}
	spec, hasSpec := a.Runtime.Bundle.Operations[blk.OperationID]
	schemaName := ""
	var fields []string
	if hasSpec && spec.RequestSchema != nil {
		for k, s := range a.Runtime.Bundle.OpenAPI.Components.Schemas {
			if a.Runtime.Bundle.ResolveSchema(s) == spec.RequestSchema {
				schemaName = k
				break
			}
		}
		fields = orderedSchemaFields(spec.RequestSchema)
	}
	for _, field := range fields {
		hint := a.Runtime.Bundle.EffectiveFieldHint(schemaName, field, blk.Fields)
		if hint.Hidden {
			continue
		}
		lbl := field
		if hint.LabelKey != "" {
			lbl = tr.T(hint.LabelKey)
		} else {
			lbl = titleCase(field)
		}
		placeholder := ""
		if hint.PlaceholderKey != "" {
			placeholder = tr.T(hint.PlaceholderKey)
		}
		used := a.drawInput(x, y, w, blk.OperationID, field, lbl, placeholder, hint.Widget == "password", modalLayer)
		y += used + 1
	}

	submitLabel := tr.T(blk.SubmitLabelKey)
	if submitLabel == "" {
		submitLabel = blk.OperationID
	}
	opID := blk.OperationID
	onSuccess := blk.OnSuccess
	confirmKey := blk.ConfirmKey
	fieldList := append([]string(nil), fields...)
	btnID := "btn:" + opID
	if modalLayer {
		btnID = "modal:btn:" + opID
	}
	a.drawButton(x, y, w, submitLabel, "primary", true, true, &SemanticWidget{
		ID: btnID, Slot: blk.Slot, Kind: "button", OperationID: opID,
		Label: submitLabel, ModalLayer: modalLayer,
		OnActivate: func() {
			body := map[string]any{}
			for _, f := range fieldList {
				body[f] = a.InputValue(opID, f)
			}
			a.RequestAction(opID, a.Runtime.CurrentParams, body, onSuccess, confirmKey)
		},
	})
	return y + 2
}

func orderedSchemaFields(s *uiclient.OpenAPISchema) []string {
	if s == nil {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for _, req := range s.Required {
		if _, ok := s.Properties[req]; ok && !seen[req] {
			out = append(out, req)
			seen[req] = true
		}
	}
	var rest []string
	for k := range s.Properties {
		if !seen[k] {
			rest = append(rest, k)
		}
	}
	// Deterministic ordering for remaining optional fields.
	for i := 0; i < len(rest); i++ {
		for j := i + 1; j < len(rest); j++ {
			if rest[j] < rest[i] {
				rest[i], rest[j] = rest[j], rest[i]
			}
		}
	}
	return append(out, rest...)
}

func (a *TUIApp) drawMarkdown(x, y, w, maxLines int, md string, bg RGB, slot string) int {
	if maxLines <= 0 || md == "" {
		return y
	}
	lines := strings.Split(strings.ReplaceAll(md, "\r\n", "\n"), "\n")
	curY := y
	endY := y + maxLines
	idx := 0
	for _, raw := range lines {
		if curY >= endY {
			break
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			curY++
			continue
		}
		clean := strings.ReplaceAll(strings.ReplaceAll(trimmed, "**", ""), "`", "")
		if strings.HasPrefix(clean, "## ") || strings.HasPrefix(clean, "### ") {
			hText := strings.TrimLeft(clean, "# ")
			a.Screen.DrawText(x, curY, w, hText, Style{FG: ColorCyan, BG: bg, Bold: true})
			a.registerWidget(&SemanticWidget{
				ID: fmt.Sprintf("md:h:%s:%d", slot, idx), Slot: slot, Kind: "markdown-heading", Role: "heading",
				Label: hText, Rect: Rect{X: x, Y: curY, W: min(len([]rune(hText)), w), H: 1},
			})
			curY++
			idx++
			continue
		}
		st := Style{FG: ColorTextMuted, BG: bg}
		if strings.HasPrefix(clean, "> ") {
			clean = "│ " + strings.TrimPrefix(clean, "> ")
			st = Style{FG: ColorWarning, BG: bg}
		} else if strings.HasPrefix(clean, "- ") {
			clean = "• " + strings.TrimPrefix(clean, "- ")
		}
		wrapped := WrapText(clean, w)
		for _, wl := range wrapped {
			if curY >= endY {
				break
			}
			a.Screen.DrawTextRaw(x, curY, w, wl, st)
			a.registerWidget(&SemanticWidget{
				ID: fmt.Sprintf("md:p:%s:%d", slot, idx), Slot: slot, Kind: "markdown", Role: "paragraph",
				Label: wl, Rect: Rect{X: x, Y: curY, W: min(len([]rune(wl)), w), H: 1},
			})
			curY++
			idx++
		}
	}
	return curY
}

// Shell #3: app-workspace (/orders, /orders/:id, /customers, /customers/:id)
func (a *TUIApp) renderAppWorkspace(page uiclient.PageDefinition, w, h int) {
	if strings.HasSuffix(page.Key, "Detail") {
		a.renderDetailPage(page, w, h)
		return
	}
	a.renderListPage(page, w, h)
}

func (a *TUIApp) renderListPage(page uiclient.PageDefinition, w, h int) {
	tr := a.Runtime.Translator
	topY := 3
	bodyH := max(14, h-5)
	panel := Rect{X: 1, Y: topY, W: w - 2, H: bodyH}
	title := tr.T(page.TitleKey)
	a.Screen.DrawBox(panel, title, Style{FG: ColorBorder, BG: ColorBgSurface}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	curY := topY + 1
	// Header row with title + optional "+ Create" button.
	a.Screen.DrawText(panel.X+2, curY, panel.W-30, title, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
	a.registerWidget(&SemanticWidget{
		ID: "heading:" + page.Key, Slot: "header", Kind: "heading", Role: "heading", Label: title,
		Rect: Rect{X: panel.X + 2, Y: curY, W: min(len([]rune(title)), panel.W-30), H: 1},
	})
	for _, blk := range page.Blocks {
		if blk.Slot == "header" && blk.Kind == "act" && blk.Variant == "modal" && a.Runtime.BlockVisible(blk) {
			lbl := "+ " + tr.T(blk.TitleKey)
			bw := len([]rune(lbl)) + 4
			opID := blk.OperationID
			a.drawButton(panel.X+panel.W-2-bw, curY, bw, lbl, "primary", true, true, &SemanticWidget{
				ID: "btn:open:" + opID, Slot: "header", Kind: "button", OperationID: opID, Label: tr.T(blk.TitleKey),
				OnActivate: func() {
					a.seedCreateOrderDefaults()
					a.Runtime.OpenDialog = "create"
					a.Runtime.FieldErrors = map[string][]string{}
					a.FocusedID = "modal:input:createOrderDraft:amount"
				},
			})
		}
	}
	curY += 2

	var tblBlk *uiclient.Block
	for i := range page.Blocks {
		if page.Blocks[i].Kind == "view" && page.Blocks[i].Variant == "table" {
			tblBlk = &page.Blocks[i]
			break
		}
	}
	if tblBlk == nil {
		return
	}

	// Quick filter chips (e.g. status).
	if len(tblBlk.QuickFilters) > 0 {
		fx := panel.X + 2
		for _, qf := range tblBlk.QuickFilters {
			options := []string{"", "DRAFT", "SUBMITTED", "UNDER_REVIEW", "APPROVED", "REJECTED", "CANCELLED", "EXPIRED"}
			activeVal := uiclient.FormatScalar(a.Runtime.ActiveFilters[qf])
			for _, opt := range options {
				lbl := "ALL"
				if opt != "" {
					lbl = opt
				}
				cw := len([]rune(lbl)) + 2
				if fx+cw >= panel.X+panel.W-2 {
					break
				}
				isSel := activeVal == opt
				st := Style{FG: ColorTextMuted, BG: ColorBgSubcard}
				if isSel {
					st = Style{FG: ColorCyan, BG: ColorCyanDim, Bold: true}
				}
				id := "filter:" + qf + ":" + lbl
				if a.FocusedID == id {
					st = Style{FG: ColorTextInverse, BG: ColorCyan, Bold: true}
				}
				a.Screen.DrawTextRaw(fx, curY, cw, " "+lbl+" ", st)
				field := qf
				val := opt
				a.registerWidget(&SemanticWidget{
					ID: id, Slot: "main", Kind: "filter", Role: "option", Label: lbl,
					Enabled: true, Focusable: true, Rect: Rect{X: fx, Y: curY, W: cw, H: 1},
					OnActivate: func() {
						if val == "" {
							_ = a.Runtime.SetQuickFilter(field, nil)
						} else {
							_ = a.Runtime.SetQuickFilter(field, val)
						}
						a.SelectedTableRow = 0
					},
				})
				fx += cw + 1
			}
			curY += 2
		}
	}

	items := uiclient.ExtractItems(a.Runtime.PageData["items"])
	if a.SelectedTableRow >= len(items) {
		a.SelectedTableRow = max(0, len(items)-1)
	}
	a.drawDataTable(panel.X+2, curY, panel.W-4, panel.Y+panel.H-curY-1, *tblBlk, items, true)
}

func (a *TUIApp) drawDataTable(x, y, w, maxH int, blk uiclient.Block, items []map[string]any, selectable bool) {
	if maxH < 2 || len(blk.Columns) == 0 {
		return
	}
	tr := a.Runtime.Translator
	colW := computeColumnWidths(blk.Columns, w-3)

	// Table header row.
	cx := x + 2
	for i, col := range blk.Columns {
		hHint := a.Runtime.Bundle.EffectiveFieldHint(blk.Schema, col, nil)
		hdr := strings.ToUpper(titleCase(col))
		if hHint.LabelKey != "" {
			hdr = strings.ToUpper(tr.T(hHint.LabelKey))
		}
		a.Screen.DrawText(cx, y, colW[i]-1, hdr, Style{FG: ColorTextDim, BG: ColorBgSurface, Bold: true})
		cx += colW[i]
	}
	a.Screen.DrawHLine(x, y+1, w, '─', '─', '─', Style{FG: ColorBorder, BG: ColorBgSurface})

	if len(items) == 0 {
		a.Screen.DrawText(x+2, y+2, w-4, "No records found.", Style{FG: ColorTextMuted, BG: ColorBgSurface})
		return
	}

	rowY := y + 2
	maxRows := maxH - 2
	for i, row := range items {
		if i >= maxRows {
			break
		}
		id := fmt.Sprintf("row:%d", i)
		selected := selectable && i == a.SelectedTableRow
		focused := selectable && a.FocusedID == id
		rowBG := ColorBgSurface
		if selected {
			rowBG = ColorBgSubcard
		}
		if focused {
			rowBG = ColorCyanDim
		}
		a.Screen.FillRect(Rect{X: x, Y: rowY, W: w, H: 1}, ' ', Style{FG: ColorText, BG: rowBG})
		if selected || focused {
			a.Screen.SetCell(x, rowY, '▸', Style{FG: ColorCyan, BG: rowBG, Bold: true})
		}

		cx = x + 2
		for ci, col := range blk.Columns {
			hint := a.Runtime.Bundle.EffectiveFieldHint(blk.Schema, col, nil)
			val := a.formatCellValue(blk.Schema, col, hint, row)
			if hint.Widget == "badge" {
				tone := a.Runtime.Bundle.FieldTone(blk.Schema, col, val)
				a.Screen.DrawBadge(cx, rowY, colW[ci]-1, val, tone, rowBG)
			} else {
				a.Screen.DrawText(cx, rowY, colW[ci]-1, val, Style{FG: ColorText, BG: rowBG})
			}
			cx += colW[ci]
		}

		if selectable && blk.OnSelect != nil && blk.OnSelect.Navigate != nil {
			rowCopy := uiclient.CloneMap(row)
			nav := blk.OnSelect.Navigate
			rowIdx := i
			a.registerWidget(&SemanticWidget{
				ID: id, Slot: "main", Kind: "row", Role: "row",
				Label:     fmt.Sprintf("%s %s", blk.Schema, uiclient.FormatScalar(rowCopy["id"])),
				Enabled:   true,
				Focusable: true,
				Rect:      Rect{X: x, Y: rowY, W: w, H: 1},
				OnActivate: func() {
					a.SelectedTableRow = rowIdx
					_ = a.Runtime.ApplyReaction(&uiclient.Reaction{Navigate: nav}, rowCopy)
				},
			})
		}
		rowY++
	}
}

func (a *TUIApp) formatCellValue(schema, field string, hint uiclient.FieldHint, row map[string]any) string {
	raw := row[field]
	if hint.Widget == "lookup" && hint.Lookup != nil && hint.Lookup.Schema == "CustomerDto" {
		return a.Runtime.CustomerLabel(uiclient.FormatScalar(raw))
	}
	if hint.Widget == "currency" {
		curField := hint.CurrencyField
		if curField == "" {
			curField = "currency"
		}
		return uiclient.FormatCurrency(raw, uiclient.FormatScalar(row[curField]))
	}
	return uiclient.FormatScalar(raw)
}

func (a *TUIApp) renderDetailPage(page uiclient.PageDefinition, w, h int) {
	tr := a.Runtime.Translator
	item, _ := a.Runtime.PageData["item"].(map[string]any)
	topY := 3
	bodyH := max(14, h-5)
	panel := Rect{X: 1, Y: topY, W: w - 2, H: bodyH}

	baseTitle := tr.T(page.TitleKey)
	if item != nil {
		if idStr := uiclient.FormatScalar(item["id"]); idStr != "" {
			if strings.HasPrefix(page.Key, "orders") {
				baseTitle = fmt.Sprintf("%s #%s", tr.T("orders.detail.title"), TruncateRunes(idStr, 14))
			} else if lbl := uiclient.FormatScalar(item["name"]); lbl != "" {
				baseTitle = fmt.Sprintf("%s – %s", uiclient.FormatScalar(item["customerNumber"]), lbl)
			}
		}
	}
	a.Screen.DrawBox(panel, baseTitle, Style{FG: ColorBorder, BG: ColorBgSurface}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	curY := topY + 1
	// Back link + Flow-Bar header row.
	backRoute := "/orders"
	backLabel := "← " + tr.T("nav.orders")
	if strings.HasPrefix(page.Key, "customers") {
		backRoute = "/customers"
		backLabel = "← " + tr.T("nav.customers")
	}
	a.drawButton(panel.X+2, curY, 24, backLabel, "neutral", true, false, &SemanticWidget{
		ID: "btn:back", Slot: "header", Kind: "link", Role: "link", Label: backLabel,
		OnActivate: func() { _ = a.Runtime.Navigate(backRoute) },
	})

	// Render header flow-bar buttons right-aligned.
	var flowBlk *uiclient.Block
	for i := range page.Blocks {
		if page.Blocks[i].Slot == "header" && page.Blocks[i].Kind == "act" && page.Blocks[i].Variant == "flow-bar" {
			flowBlk = &page.Blocks[i]
			break
		}
	}
	if flowBlk != nil {
		allowed, blocked := a.Runtime.ActiveFlows(*flowBlk)
		opOrder := []string{"submitOrder", "managerApprove", "cancelOrder"}
		for opID := range flowBlk.FlowUx {
			if !slicesContains(opOrder, opID) {
				opOrder = append(opOrder, opID)
			}
		}
		rx := panel.X + panel.W - 2
		// Draw right-to-left so layout is exact.
		for i := len(opOrder) - 1; i >= 0; i-- {
			opID := opOrder[i]
			ux, ok := flowBlk.FlowUx[opID]
			if !ok {
				continue
			}
			isAllowed := slicesContains(allowed, opID)
			reason := blocked[opID]
			lbl := tr.T(ux.LabelKey)
			bw := len([]rune(lbl)) + 4
			rx -= bw
			opCopy := opID
			uxCopy := ux
			a.drawButton(rx, curY, bw, lbl, ux.Tone, isAllowed, isAllowed && ux.Tone == "primary", &SemanticWidget{
				ID: "flow:" + opID, Slot: "header", Kind: "button", OperationID: opID,
				Label: lbl, BlockedReason: reason,
				OnActivate: func() {
					a.RequestAction(opCopy, a.Runtime.CurrentParams, nil, flowBlk.OnSuccess, uxCopy.ConfirmKey)
				},
			})
			rx -= 2
		}
	}

	curY += 2
	a.Screen.DrawHLine(panel.X+1, curY, panel.W-2, '─', '─', '─', Style{FG: ColorBorder, BG: ColorBgSurface})
	curY += 1

	// Detail sections & related tables.
	for _, blk := range page.Blocks {
		if blk.Slot != "main" || !a.Runtime.BlockVisible(blk) {
			continue
		}
		if blk.Kind == "view" && blk.Variant == "detail" {
			for _, sec := range blk.Sections {
				if curY >= panel.Y+panel.H-2 {
					break
				}
				secTitle := tr.T(sec.TitleKey)
				a.Screen.DrawText(panel.X+2, curY, panel.W-4, secTitle, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true})
				curY += 1
				cols := max(1, sec.Columns)
				cellW := (panel.W - 4) / cols
				cx := 0
				for _, field := range sec.Fields {
					if curY >= panel.Y+panel.H-2 {
						break
					}
					hint := a.Runtime.Bundle.EffectiveFieldHint(blk.Schema, field, nil)
					if hint.Hidden {
						continue
					}
					lbl := titleCase(field)
					if hint.LabelKey != "" {
						lbl = tr.T(hint.LabelKey)
					}
					if hint.Widget == "sub-table" && item != nil {
						if cx > 0 {
							curY += 2
							cx = 0
						}
						lines := uiclient.ExtractItems(item[field])
						subBlk := uiclient.Block{Schema: "OrderLineDto", Columns: hint.Columns}
						a.drawDataTable(panel.X+2, curY, panel.W-4, min(panel.Y+panel.H-curY-1, len(lines)+4), subBlk, lines, false)
						curY += len(lines) + 4
						continue
					}
					val := ""
					if item != nil {
						val = a.formatCellValue(blk.Schema, field, hint, item)
					}
					fx := panel.X + 2 + cx*cellW
					a.Screen.DrawText(fx, curY, cellW-2, lbl, Style{FG: ColorTextDim, BG: ColorBgSurface})
					if hint.Widget == "badge" {
						tone := a.Runtime.Bundle.FieldTone(blk.Schema, field, val)
						bw := a.Screen.DrawBadge(fx, curY+1, cellW-2, val, tone, ColorBgSurface)
						a.registerWidget(&SemanticWidget{
							ID: "badge:" + field, Slot: "main", Kind: "badge", FieldName: field,
							Role: "status", Label: val, Tone: tone,
							Rect: Rect{X: fx, Y: curY + 1, W: bw, H: 1},
						})
					} else {
						a.Screen.DrawText(fx, curY+1, cellW-2, val, Style{FG: ColorText, BG: ColorBgSurface, Bold: true})
					}
					cx++
					if cx >= cols {
						cx = 0
						curY += 3
					}
				}
				if cx > 0 {
					curY += 3
				}
			}
		} else if blk.Kind == "view" && blk.Variant == "table" {
			// Related child table (e.g. customer recentOrders).
			if curY < panel.Y+panel.H-4 {
				relTitle := tr.T(blk.TitleKey)
				a.Screen.DrawText(panel.X+2, curY, panel.W-4, relTitle, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true})
				curY += 1
				var relItems []map[string]any
				for bi, b := range page.Blocks {
					if b.TitleKey == blk.TitleKey && b.OperationID == blk.OperationID {
						relItems = uiclient.ExtractItems(a.Runtime.ViewData[fmt.Sprintf("block_%d", bi)])
						break
					}
				}
				a.drawDataTable(panel.X+2, curY, panel.W-4, panel.Y+panel.H-curY-1, blk, relItems, false)
			}
		}
	}
}

func (a *TUIApp) renderConfirmModal(w, h int) {
	mw := min(64, max(34, w-8))
	mh := 9
	mx := (w - mw) / 2
	my := (h - mh) / 2
	box := Rect{X: mx, Y: my, W: mw, H: mh}
	a.Screen.DrawBox(box, "Confirm Action", Style{FG: ColorCyan, BG: ColorBgSubcard, Bold: true}, Style{FG: ColorCyan, BG: ColorBgSubcard, Bold: true}, ColorBgSubcard)
	a.Screen.DrawWrapped(mx+3, my+2, mw-6, 3, a.ConfirmModal.Message, Style{FG: ColorText, BG: ColorBgSubcard})

	opID := a.ConfirmModal.OperationID
	confirmFn := a.ConfirmModal.OnConfirm
	btnY := my + mh - 3
	a.drawButton(mx+3, btnY, 14, "Confirm", "danger", true, false, &SemanticWidget{
		ID: "modal:confirm", Kind: "button", OperationID: opID, Label: "Confirm", ModalLayer: true,
		OnActivate: func() {
			a.ConfirmModal = nil
			if confirmFn != nil {
				confirmFn()
			}
		},
	})
	a.drawButton(mx+19, btnY, 14, "Cancel", "neutral", true, false, &SemanticWidget{
		ID: "modal:cancel", Kind: "button", Label: "Cancel", ModalLayer: true,
		OnActivate: func() {
			a.ConfirmModal = nil
		},
	})
}

func (a *TUIApp) seedCreateOrderDefaults() {
	if a.InputValue("createOrderDraft", "customerId") == "" {
		a.SetInputValue("createOrderDraft", "customerId", uiclient.DemoCustAcme)
	}
	if a.InputValue("createOrderDraft", "currency") == "" {
		a.SetInputValue("createOrderDraft", "currency", "EUR")
	}
	if a.InputValue("createOrderDraft", "productId") == "" {
		a.SetInputValue("createOrderDraft", "productId", uiclient.DemoProdValve)
	}
	if a.InputValue("createOrderDraft", "quantity") == "" {
		a.SetInputValue("createOrderDraft", "quantity", "1")
	}
}

func (a *TUIApp) renderCreateOrderModal(page uiclient.PageDefinition, w, h int) {
	tr := a.Runtime.Translator
	mw := min(68, max(40, w-8))
	mh := min(23, h-4)
	mx := (w - mw) / 2
	my := (h - mh) / 2
	box := Rect{X: mx, Y: my, W: mw, H: mh}
	title := tr.T("orders.create.title")
	a.Screen.DrawBox(box, title, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, Style{FG: ColorCyan, BG: ColorBgSurface, Bold: true}, ColorBgSurface)

	iy := my + 2
	ix := mx + 3
	iw := mw - 6
	iy += a.drawInput(ix, iy, iw, "createOrderDraft", "customerId", tr.T("order.field.customer")+" (UUID)", uiclient.DemoCustAcme, false, true) + 1
	iy += a.drawInput(ix, iy, iw, "createOrderDraft", "amount", tr.T("order.field.amount"), "1490.00", false, true) + 1
	iy += a.drawInput(ix, iy, iw, "createOrderDraft", "currency", "Currency", "EUR", false, true) + 1
	iy += a.drawInput(ix, iy, iw, "createOrderDraft", "productId", "Product UUID", uiclient.DemoProdValve, false, true) + 1
	iy += a.drawInput(ix, iy, iw, "createOrderDraft", "quantity", "Quantity", "1", false, true) + 1

	var onSuccess *uiclient.Reaction
	if dlg, ok := page.Dialogs["create"]; ok && len(dlg.Blocks) > 0 {
		onSuccess = dlg.Blocks[0].OnSuccess
	}
	submitLbl := tr.T("orders.create.submit")
	btnY := min(my+mh-2, iy)
	bw := a.drawButton(ix, btnY, 22, submitLbl, "primary", true, true, &SemanticWidget{
		ID: "modal:btn:createOrderDraft", Kind: "button", OperationID: "createOrderDraft", Label: submitLbl, ModalLayer: true,
		OnActivate: func() {
			qty := 1
			fmt.Sscanf(a.InputValue("createOrderDraft", "quantity"), "%d", &qty)
			body := map[string]any{
				"customerId": a.InputValue("createOrderDraft", "customerId"),
				"amount":     a.InputValue("createOrderDraft", "amount"),
				"currency":   strings.ToUpper(strings.TrimSpace(a.InputValue("createOrderDraft", "currency"))),
				"lines": []any{
					map[string]any{
						"position":  1,
						"productId": a.InputValue("createOrderDraft", "productId"),
						"quantity":  qty,
					},
				},
			}
			ok, _ := a.Runtime.ExecuteAction("createOrderDraft", nil, body, onSuccess, "")
			if ok {
				_ = a.Runtime.RefreshData()
			}
		},
	})
	a.drawButton(ix+bw+2, btnY, 14, "Cancel", "neutral", true, false, &SemanticWidget{
		ID: "modal:cancel", Kind: "button", Label: "Cancel", ModalLayer: true,
		OnActivate: func() {
			a.Runtime.OpenDialog = ""
			a.Runtime.FieldErrors = map[string][]string{}
		},
	})
}

func titleCase(s string) string {
	if s == "" {
		return ""
	}
	r := []rune(s)
	if r[0] >= 'a' && r[0] <= 'z' {
		r[0] -= 'a' - 'A'
	}
	return string(r)
}

func computeColumnWidths(cols []string, usable int) []int {
	weights := make([]int, len(cols))
	total := 0
	for i, c := range cols {
		switch c {
		case "customerId", "name":
			weights[i] = 36
		case "id":
			weights[i] = 30
		case "amount", "autoApproveLimit":
			weights[i] = 18
		case "status", "blocked":
			weights[i] = 16
		default:
			weights[i] = 20
		}
		total += weights[i]
	}
	out := make([]int, len(cols))
	used := 0
	for i := range cols {
		out[i] = max(8, usable*weights[i]/max(1, total))
		used += out[i]
	}
	if len(out) > 0 && usable > used {
		out[len(out)-1] += usable - used
	}
	return out
}
