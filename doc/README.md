# `@portloom/doc`

One `*.doc.portloom.yaml` becomes Word, PDF and Excel. The definition holds the structure, the data file the content and the theme the look.

```bash
cd doc && npm install && npm run build
node dist/cli.js examples/invoice.doc.portloom.yaml --data examples/invoice.data.yaml --to pdf,docx,xlsx --out dist/examples
```

`--data` replaces the data that the definition names. The schema is [`doc-portloom.schema.json`](../schemas/v1/doc-portloom.schema.json).

## Definition

```yaml
title: Invoice {number}
theme: company.theme.yaml      # or the theme itself
data: invoice.data.yaml        # or the data itself
body:
  - "# Invoice {number}"       # text: a small Markdown
  - fields: { Date: date }     # label and value
  - table: lines
    columns:
      Service: text
      Amount: quantity * price | money
    sum: Amount
  - row: [Left, Right]         # blocks side by side
    widths: [3, 2]
  - if: discount > 0
    text: Deduct *{discount | percent}*.
```

| Part | Meaning |
| :--- | :--- |
| `text` | `#` to `###`, paragraphs, lists, `**bold**`, `*italic*`, `![45](logo.png)` (45 mm wide), `---` for a page break. A plain string is short for it. |
| `fields` | `{Label: expression}`, or `[path, path]` with labels from the names. |
| `table` | A list of the data. `columns` as in `fields`; without it, every key of the first row. `sum` adds a total row. |
| `row` | Cells side by side, each a block or a list of blocks. |
| `body` | Groups blocks under one `if` or `each`. |
| `if`, `each`, `align` | Apply to any block; `align` to text and images. |

Expressions know paths, `+ - * /`, comparisons, `sum(list, expression)` and `count(list)`. Formats are `text`, `number`, `int`, `money`, `percent` and `date`. ISO dates, alignment and column widths need no hint.

## Page, header and footer

These three keys stand in the theme, and a document may replace them.

```yaml
page: { size: A4, landscape: false, margin: [25, 20] }   # millimetres
header:
  first: [ "![45](logo.png)" ]                           # any blocks
  rest: "{title} | Example Ltd"
footer: "left | center | Page {page} of {pages}"
```

## Limits

- An Excel header holds text only, at most 255 characters, so a logo there is left out.
- All blocks of an Excel sheet share its columns, so `widths` is approximate there. Each level 1 heading starts a sheet.
- PDF always uses the embedded font Roboto; `font` of the theme applies to Word and Excel.
- Computed `fields` are constants in Excel. Table columns and totals are live formulas.
- There is no table of contents, no nested list and no text flowing from column to column.

## Extend

A renderer is a function from the neutral model of `src/model.ts` to bytes, plus one entry in `src/cli.ts`.
