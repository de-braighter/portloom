import { parseSpecFile } from "../spec/parser.js";
import { validateDocument } from "../validator/validator.js";
import { writeGeneratedBundle } from "./generator.js";

function readFlag(args: string[], names: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    for (const name of names) {
      if (arg === name && i + 1 < args.length) {
        return args[i + 1] ?? "";
      }
      if (arg.startsWith(`${name}=`)) {
        return arg.slice(name.length + 1);
      }
    }
  }
  return "";
}

function main(): void {
  const args = process.argv.slice(2);
  const specPath = readFlag(args, ["--spec", "-spec"]);
  const outDir = readFlag(args, ["--out", "-out"]);
  if (!specPath || !outDir) {
    process.stderr.write("usage: portloom-ts-codegen --spec <orders.openapi.yaml> --out <dir>\n");
    process.exit(2);
  }
  const doc = parseSpecFile(specPath);
  const report = validateDocument(doc);
  if (!report.isValid()) {
    process.stderr.write(`validation error:\n${report.format()}\n`);
    process.exit(1);
  }
  const count = writeGeneratedBundle(doc, outDir);
  process.stdout.write(`Generated ${count} TypeScript files into ${outDir}\n`);
}

main();
