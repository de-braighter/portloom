// Builds the conformance cases: each input of inputs.json with the model, or the refusal, that this reference answers.
// `node conformance/cases.ts --write` writes cases.json; the test compares, so a change of behaviour shows as a diff of that file.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { build, Expressions } from "../src/build.ts";
import { readImage } from "../src/image.ts";
import { jsonOf } from "../src/json.ts";

type Input = { name: string; definition: unknown; data?: Record<string, unknown>; theme?: unknown; images?: Record<string, string> };
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const example = (name: string) => parse(readFileSync(at(`../examples/${name}`), "utf8"));
/** One transparent pixel stands for the logo, so the cases stay small; a port reads its size from the bytes. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
/** The two examples run as cases too, so a port proves itself on whole documents. */
const EXAMPLES: Input[] = [
  { name: "example-invoice", definition: example("invoice.doc.portloom.yaml"), data: example("invoice.data.yaml"), theme: example("company.theme.yaml"), images: { "logo.png": PIXEL } },
  { name: "example-report", definition: example("report.doc.portloom.yaml") },
];

export function answerOf(input: Input, expressions: Expressions = Expressions.computed): { model: unknown } | { error: string } {
  const image = (path: string) => {
    const bytes = input.images?.[path];
    if (bytes === undefined) throw new Error(`the image ${path} is not among the images of the case`);
    return readImage(Buffer.from(bytes, "base64"), path);
  };
  try {
    return { model: jsonOf(build({ yaml: input.definition, image }, input.data, input.theme === undefined ? undefined : { yaml: input.theme, image }, { expressions })) };
  } catch (thrown) { return { error: (thrown as Error).message }; }
}
export const inputs = (): Input[] => [...(JSON.parse(readFileSync(at("inputs.json"), "utf8")) as Input[]), ...EXAMPLES];
/**
 * `core` says that the case computes nothing: a port that knows only the core must answer it alike. A case that computes
 * holds, as `coreError`, the refusal that such a port gives instead.
 */
function caseOf(input: Input) {
  const answer = answerOf(input), inCore = answerOf(input, Expressions.core);
  const core = JSON.stringify(answer) === JSON.stringify(inCore);
  if (!core && !("error" in inCore)) throw new Error(`${input.name}: the core answers a model that differs`);
  return { ...input, core, ...answer, ...(!core && "error" in inCore && { coreError: inCore.error }) };
}
export const casesText = (): string => `${JSON.stringify(inputs().map(caseOf), null, 1)}\n`;

if (process.argv.includes("--write")) writeFileSync(at("cases.json"), casesText());
