# `@portloom/doc`

One `*.doc.portloom.yaml` becomes Word, PDF and Excel. The definition holds the structure, the data file the content and the theme the look.

It works in two steps, and the value between them is the contract:

1. `build` reads the definition with its data and theme into the **neutral model**, a plain value that [`doc-model.schema.json`](../schemas/v1/doc-model.schema.json) describes as JSON.
2. A renderer turns the model into the bytes of one format. It knows no YAML, no data and no expression.

So a host in another language, or one that holds its definitions in a graph, builds the same model and shares the renderers, or brings its own.

```bash
cd doc && npm install && npm run build
node dist/cli.js examples/invoice.doc.portloom.yaml --data examples/invoice.data.yaml --to pdf,docx,xlsx --out dist/examples
```

`--data` replaces the data that the definition names. `--to json` writes the model itself. `--core` refuses whatever computes a value, see [the core](#the-core-and-what-lies-beyond-it).
The schema of a definition is [`doc-portloom.schema.json`](../schemas/v1/doc-portloom.schema.json). A definition may be YAML or JSON: `build` takes the parsed value.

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
| `fields` | `{Label: expression}`, or `[path, path]` with labels from the names, or a list of `{Label: expression}`. A label that is a whole number, such as a year, needs the list, since a map does not keep it in its place. |
| `table` | A list of the data. `columns` as in `fields`; without it, every key of the first row. `totals: {Amount: net \| money}` adds a total row from the data; `sum` adds one that the table computes. |
| `row` | Cells side by side, each a block or a list of blocks. |
| `body` | Groups blocks under one `if` or `each`. |
| `if`, `each`, `align` | Apply to any block; `align` to text and images. |

Formats are `text`, `number`, `int`, `money`, `percent` and `date`. ISO dates, alignment and column widths need no hint.
A day is a text `YYYY-MM-DD`. A time after it is left out, so no time zone moves the day, and a day that no calendar holds, such as 30 February, is refused.

## The core and what lies beyond it

The **core** of a definition is structure: blocks, paths into the data, formats, and comparisons for `if`. It computes no value.
A host that has a place for computation uses the core alone: its rules or queries compute each amount, exactly and once, and the document shows it.
`build(source, data, theme, { expressions: Expressions.core })` refuses a definition that computes, and names the place. It reads the whole definition for that, also a branch that the data at hand does not reach, so a host can judge a definition when it is stored.
A format still shapes a value in the core: `money` rounds to the cent.

Beyond the core, for data that nothing else computes, an expression may use `+ - * /`, `sum(list, expression)`, `count(list)` and `round(value, digits)`, and a table may `sum` a column. Only these become live formulas in Excel.

Money is exact to the cent in both. A value of the format `money` is rounded to two decimals, half away from zero, when the model is built.
A table's `sum` adds the rounded amounts, so it equals the sum of the lines that a reader sees, and Excel's `ROUND` and `SUM` give the same.
A column that computes reads a `money` column of its row as that column shows it: a quantity of 100 at a price shown as 1.01 gives 101.00, in Word, PDF and the sheet's formula.
`sum(list, expression)` adds exact values. To equal a table's total it must round each line itself, as `sum(lines, round(quantity * price, 2))` does.
In `sum(list, expression)` a row whose value is null adds nothing, as an empty cell does in a total; a text there is refused. A row that lacks the key is refused, unless the data around the list holds that name.

## Use it from code

```ts
import { build, readImage } from "@portloom/doc";          // or "@portloom/doc/build": no Node.js needed
import { renderDocx } from "@portloom/doc/docx";           // "@portloom/doc/xlsx", "@portloom/doc/pdf" (Node.js only)
import { jsonOf } from "@portloom/doc/json";

const model = build({ yaml: definition, image: (path) => readImage(bytesOf(path), path) }, data);
const file: Uint8Array = await renderDocx(model);          // bytes, in a browser too
const wire = JSON.stringify(jsonOf(model));                // the model for a renderer elsewhere
```

## A port in another language

[`conformance/cases.json`](conformance/cases.json) holds 96 cases: a definition, its data, theme and images, and the model or the refusal that this package answers.
A port passes when it answers every case with `"core": true` alike, value for value and message for message. A case that computes holds, as `coreError`, the refusal of a port that knows the core alone.
`npm run conformance` writes the file again; the tests fail while it differs, so a change of behaviour shows as a diff.

The cases with a locale other than `en` name `group` and `decimal` in their theme, so they do not depend on the locale data of a runtime.

## Page, header and footer

These three keys stand in the theme, and a document may replace them.

```yaml
page: { size: A4, landscape: false, margin: [25, 20] }   # millimetres
header:
  first: [ "![45](logo.png)" ]                           # any blocks
  rest: "{title} | Example Ltd"
footer: "left | center | Page {page} of {pages}"
```

The theme also holds `font`, `size`, `color`, `locale`, `currency` and `total`, the word of a total row.
`group` and `decimal` name the signs of a number, such as `group: "’"`. A theme that names them gives the same text in every runtime.

## Limits

- An Excel header holds text only, at most 255 characters, so a logo there is left out.
- All blocks of an Excel sheet share its columns, so `widths` is approximate there. Each level 1 heading starts a sheet.
- PDF always uses the embedded font Roboto; `font` of the theme applies to Word and Excel.
- Computed `fields` are constants in Excel. Table columns and totals are live formulas.
- There is no table of contents, no nested list and no text flowing from column to column.
- Without `group` and `decimal` in the theme, the text of a number follows the runtime's locale data: Node.js 24 writes `1'234.50` for `de-CH`, Java 21 writes `1’234.50`. The text of a day always follows it, and so does the grouping of a number: for 9 of 55 locales that a review compared, such as `es` and `it`, Java groups a four-digit amount where Node.js does not.
- Only `money` is rounded when the model is built. A column of `number` shows two decimals, and its computed total adds the unrounded values.
- `jsonOf` writes the model; nothing here reads it back yet, so a renderer cannot take a model that another language built.
- No file was opened in Microsoft Office by the tests; they read the files with exceljs and as XML.

## Extend

A renderer is a function from the neutral model of `src/model.ts` to bytes, plus one entry in `src/cli.ts`.
A change of the model changes `doc-model.schema.json` and the cases with it.
