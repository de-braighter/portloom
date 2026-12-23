import type { JsonLogicAst, JsonObj } from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";

const FORMULA_PREFIX_RE = /^=(?:\s|$)/;
const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_PART_RE = /[A-Za-z0-9_$]/;
const SAFE_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const RESERVED_KEYWORDS = new Set([
  "true",
  "false",
  "null",
  "let",
  "in",
  "if",
  "then",
  "else",
  "and",
  "or",
  "not"
]);

const ALLOWED_CALL_OPERATORS = new Set([
  "var",
  "all",
  "every",
  "some",
  "none",
  "updateByKey",
  "applyCaps",
  "filter",
  "map",
  "flatMap",
  "find",
  "distinct",
  "fromEntries",
  "groupBy",
  "sortBy",
  "reduce",
  "min",
  "max",
  "cat",
  "substr",
  "missing",
  "len",
  "count",
  "sum",
  "sumMap",
  "coalesce",
  "merge",
  "append",
  "slice",
  "get",
  "setKey",
  "omitKey",
  "keys",
  "values",
  "entries",
  "round",
  "abs",
  "ceil",
  "floor",
  "startsWith",
  "trim",
  "lower",
  "upper",
  "indexOf",
  "range",
  "padStart",
  "toNum",
  "hashKey",
  "parseCsv",
  "parseXlsx",
  "inspectWorkbook",
  "colLetters",
  "colNumber",
  "join",
  "split",
  "regexMatch",
  "daysBetween",
  "isoWeek",
  "deterministicSample",
  "bundleFindingsToTasks",
  "customFn",
  "useRule",
  "useDecision"
]);

const ITEM_SCOPED_HOFS = new Set([
  "map",
  "flatMap",
  "filter",
  "find",
  "all",
  "every",
  "some",
  "none",
  "distinct",
  "sortBy",
  "fromEntries",
  "groupBy",
  "reduce",
  "updateByKey"
]);

export function isFormulaString(value: unknown): boolean {
  return typeof value === "string" && FORMULA_PREFIX_RE.test(value);
}

type TokenKind =
  | "number"
  | "string"
  | "ident"
  | "punct"
  | "op"
  | "eof";

interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly numValue?: number;
  readonly line: number;
  readonly col: number;
}

function tokenizeExpression(src: string, location?: string): readonly Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (count = 1): void => {
    for (let k = 0; k < count; k++) {
      if (src[i] === "\n") {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
      i += 1;
    }
  };

  const fail = (msg: string): never => {
    throw new SkeletonCompileError(
      "INVALID_EXPRESSION_SYNTAX",
      `${msg} (line ${line}, col ${col})`,
      location
    );
  };

  while (i < src.length) {
    const ch = src[i]!;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance();
      continue;
    }

    // Line comments (# or //)
    if (ch === "#" || (ch === "/" && src[i + 1] === "/")) {
      while (i < src.length && src[i] !== "\n") {
        advance();
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    // String literal ('...' or "...")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      advance();
      let buf = "";
      let closed = false;
      while (i < src.length) {
        const c = src[i]!;
        if (c === quote) {
          advance();
          closed = true;
          break;
        }
        if (c === "\\") {
          advance();
          if (i >= src.length) fail("Unterminated string escape");
          const esc = src[i]!;
          advance();
          switch (esc) {
            case "n":
              buf += "\n";
              break;
            case "r":
              buf += "\r";
              break;
            case "t":
              buf += "\t";
              break;
            case "\\":
              buf += "\\";
              break;
            case "'":
              buf += "'";
              break;
            case '"':
              buf += '"';
              break;
            case "u": {
              const hex = src.slice(i, i + 4);
              if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                fail(`Invalid unicode escape \\u${hex}`);
              }
              buf += String.fromCharCode(Number.parseInt(hex, 16));
              advance(4);
              break;
            }
            default:
              buf += esc;
              break;
          }
        } else {
          buf += c;
          advance();
        }
      }
      if (!closed) fail("Unterminated string literal");
      tokens.push({ kind: "string", value: buf, line: startLine, col: startCol });
      continue;
    }

    // Number literal
    if (ch >= "0" && ch <= "9") {
      let raw = "";
      while (i < src.length && /[0-9]/.test(src[i]!)) {
        raw += src[i]!;
        advance();
      }
      if (src[i] === "." && src[i + 1] !== undefined && /[0-9]/.test(src[i + 1]!)) {
        raw += ".";
        advance();
        while (i < src.length && /[0-9]/.test(src[i]!)) {
          raw += src[i]!;
          advance();
        }
      }
      if (src[i] === "e" || src[i] === "E") {
        raw += src[i]!;
        advance();
        if (src[i] === "+" || src[i] === "-") {
          raw += src[i]!;
          advance();
        }
        if (i >= src.length || !/[0-9]/.test(src[i]!)) {
          fail(`Invalid exponent in numeric literal '${raw}'`);
        }
        while (i < src.length && /[0-9]/.test(src[i]!)) {
          raw += src[i]!;
          advance();
        }
      }
      const numValue = Number(raw);
      if (!Number.isFinite(numValue)) {
        fail(`Invalid numeric literal '${raw}'`);
      }
      tokens.push({ kind: "number", value: raw, numValue, line: startLine, col: startCol });
      continue;
    }

    // Identifiers & keywords
    if (IDENT_START_RE.test(ch)) {
      let raw = "";
      while (i < src.length && IDENT_PART_RE.test(src[i]!)) {
        raw += src[i]!;
        advance();
      }
      tokens.push({ kind: "ident", value: raw, line: startLine, col: startCol });
      continue;
    }

    // Multi-char operators
    const three = src.slice(i, i + 3);
    if (three === "===" || three === "!==") {
      advance(3);
      tokens.push({ kind: "op", value: three, line: startLine, col: startCol });
      continue;
    }

    const two = src.slice(i, i + 2);
    if (
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "!!" ||
      two === "=>"
    ) {
      advance(2);
      tokens.push({
        kind: two === "=>" ? "punct" : "op",
        value: two,
        line: startLine,
        col: startCol
      });
      continue;
    }

    // Single-char punctuation
    if (
      ch === "(" ||
      ch === ")" ||
      ch === "[" ||
      ch === "]" ||
      ch === "{" ||
      ch === "}" ||
      ch === "," ||
      ch === ":" ||
      ch === ";" ||
      ch === "." ||
      ch === "?"
    ) {
      advance();
      tokens.push({ kind: "punct", value: ch, line: startLine, col: startCol });
      continue;
    }

    // Single-char operators
    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === "<" ||
      ch === ">" ||
      ch === "!" ||
      ch === "~" ||
      ch === "="
    ) {
      advance();
      tokens.push({
        kind: ch === "=" ? "punct" : "op",
        value: ch,
        line: startLine,
        col: startCol
      });
      continue;
    }

    fail(`Unexpected character '${ch}'`);
  }

  tokens.push({ kind: "eof", value: "", line, col });
  return tokens;
}

function astContainsItemScopedHof(node: JsonLogicAst): boolean {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(astContainsItemScopedHof);
  const obj = node as Readonly<Record<string, JsonLogicAst>>;
  const op = Object.keys(obj)[0];
  if (op && ITEM_SCOPED_HOFS.has(op)) return true;
  return Object.values(obj).some(astContainsItemScopedHof);
}

function renameLambdaVarsInAst(
  node: JsonLogicAst,
  mapping: Readonly<Record<string, string>>
): JsonLogicAst {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((child) => renameLambdaVarsInAst(child, mapping));
  }
  const obj = node as Readonly<Record<string, JsonLogicAst>>;
  const op = Object.keys(obj)[0];
  if (!op) return node;
  const args = obj[op]!;

  if (op === "var") {
    const rewritePath = (p: string): string => {
      const segs = p.split(".");
      const root = segs[0] ?? "";
      const target = mapping[root];
      return target !== undefined ? [target, ...segs.slice(1)].join(".") : p;
    };
    if (typeof args === "string") {
      return { var: rewritePath(args) };
    }
    if (Array.isArray(args) && typeof args[0] === "string") {
      return {
        var: [
          rewritePath(args[0]),
          ...args.slice(1).map((a) => renameLambdaVarsInAst(a, mapping))
        ]
      };
    }
    return node;
  }

  if (op === "let" && Array.isArray(args)) {
    const rawBindings = (args[0] ?? {}) as Readonly<Record<string, JsonLogicAst>>;
    const curMap: Record<string, string> = { ...mapping };
    const nextBindings: Record<string, JsonLogicAst> = {};
    for (const [bName, bAst] of Object.entries(rawBindings)) {
      nextBindings[bName] = renameLambdaVarsInAst(bAst, curMap);
      delete curMap[bName];
    }
    const nextBody = renameLambdaVarsInAst(args[1] ?? null, curMap);
    return { let: [nextBindings, nextBody] };
  }

  if (op === "obj" && args && typeof args === "object" && !Array.isArray(args)) {
    const nextObj: Record<string, JsonLogicAst> = {};
    for (const [k, v] of Object.entries(args as Readonly<Record<string, JsonLogicAst>>)) {
      nextObj[k] = renameLambdaVarsInAst(v, mapping);
    }
    return { obj: nextObj };
  }

  const out: Record<string, JsonLogicAst> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = renameLambdaVarsInAst(v, mapping);
  }
  return out;
}

class ExpressionParser {
  private pos = 0;
  private letBindingDepth = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly location?: string
  ) {}

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  private consume(): Token {
    const tok = this.peek();
    if (tok.kind !== "eof") this.pos += 1;
    return tok;
  }

  private fail(msg: string, tok = this.peek()): never {
    throw new SkeletonCompileError(
      "INVALID_EXPRESSION_SYNTAX",
      `${msg} (line ${tok.line}, col ${tok.col})`,
      this.location
    );
  }

  private matchPunct(val: string): boolean {
    const t = this.peek();
    if (t.kind === "punct" && t.value === val) {
      this.consume();
      return true;
    }
    return false;
  }

  private expectPunct(val: string): void {
    const t = this.peek();
    if (t.kind !== "punct" || t.value !== val) {
      this.fail(`Expected '${val}', got '${t.value || "EOF"}'`, t);
    }
    this.consume();
  }

  private matchKeyword(kw: string): boolean {
    const t = this.peek();
    if (t.kind === "ident" && t.value === kw) {
      this.consume();
      return true;
    }
    return false;
  }

  private expectKeyword(kw: string): void {
    const t = this.peek();
    if (t.kind !== "ident" || t.value !== kw) {
      this.fail(`Expected keyword '${kw}', got '${t.value || "EOF"}'`, t);
    }
    this.consume();
  }

  parseRoot(): JsonLogicAst {
    const ast = this.parseExpr();
    if (this.peek().kind !== "eof") {
      this.fail(`Unexpected token '${this.peek().value}' after expression`);
    }
    return ast;
  }

  private parseExpr(): JsonLogicAst {
    if (this.peek().kind === "ident" && this.peek().value === "let") {
      return this.parseLet();
    }
    if (this.peek().kind === "ident" && this.peek().value === "if") {
      return this.parseIfThenElse();
    }
    return this.parseConditional();
  }

  private parseLet(): JsonLogicAst {
    this.expectKeyword("let");
    const bindings: Record<string, JsonLogicAst> = {};
    let count = 0;
    while (true) {
      const nameTok = this.peek();
      if (nameTok.kind !== "ident" || RESERVED_KEYWORDS.has(nameTok.value)) {
        this.fail(`Expected binding variable name in 'let', got '${nameTok.value || "EOF"}'`, nameTok);
      }
      this.consume();
      this.expectPunct("=");
      this.letBindingDepth += 1;
      try {
        bindings[nameTok.value] = this.parseExpr();
      } finally {
        this.letBindingDepth -= 1;
      }
      count += 1;
      if (this.matchPunct(",") || this.matchPunct(";")) {
        if (this.peek().kind === "ident" && this.peek().value === "in") {
          break;
        }
        continue;
      }
      break;
    }
    if (count === 0) {
      this.fail("Expected at least one variable binding in 'let'");
    }
    this.expectKeyword("in");
    const body = this.parseExpr();
    return { let: [bindings, body] };
  }

  private parseIfThenElse(): JsonLogicAst {
    const branches: JsonLogicAst[] = [];
    this.expectKeyword("if");
    while (true) {
      const savedDepth = this.letBindingDepth;
      this.letBindingDepth = 0;
      let cond: JsonLogicAst;
      let thenBranch: JsonLogicAst;
      try {
        cond = this.parseExpr();
        this.expectKeyword("then");
        thenBranch = this.parseExpr();
      } finally {
        this.letBindingDepth = savedDepth;
      }
      branches.push(cond, thenBranch);
      this.expectKeyword("else");
      if (this.peek().kind === "ident" && this.peek().value === "if") {
        this.consume();
        continue;
      }
      const elseBranch = this.parseExpr();
      branches.push(elseBranch);
      break;
    }
    return { if: branches };
  }

  private parseConditional(): JsonLogicAst {
    const cond = this.parseCoalesce();
    if (!this.matchPunct("?")) return cond;
    const branches: JsonLogicAst[] = [cond];
    while (true) {
      const thenAst = this.parseExpr();
      this.expectPunct(":");
      branches.push(thenAst);
      const next = this.parseExpr();
      if (
        next &&
        typeof next === "object" &&
        !Array.isArray(next) &&
        Array.isArray((next as Readonly<Record<string, unknown>>)["if"])
      ) {
        branches.push(...((next as Readonly<Record<string, readonly JsonLogicAst[]>>)["if"]!));
      } else {
        branches.push(next);
      }
      break;
    }
    return { if: branches };
  }

  private parseCoalesce(): JsonLogicAst {
    let left = this.parseOr();
    if (this.peek().kind === "op" && this.peek().value === "??") {
      const items: JsonLogicAst[] = [left];
      while (this.peek().kind === "op" && this.peek().value === "??") {
        this.consume();
        items.push(this.parseOr());
      }
      left = { coalesce: items };
    }
    return left;
  }

  private parseOr(): JsonLogicAst {
    let left = this.parseAnd();
    const isOr = (): boolean =>
      (this.peek().kind === "op" && this.peek().value === "||") ||
      (this.peek().kind === "ident" && this.peek().value === "or");
    if (isOr()) {
      const items: JsonLogicAst[] = [left];
      while (isOr()) {
        this.consume();
        items.push(this.parseAnd());
      }
      left = { or: items };
    }
    return left;
  }

  private parseAnd(): JsonLogicAst {
    let left = this.parseEquality();
    const isAnd = (): boolean =>
      (this.peek().kind === "op" && this.peek().value === "&&") ||
      (this.peek().kind === "ident" && this.peek().value === "and");
    if (isAnd()) {
      const items: JsonLogicAst[] = [left];
      while (isAnd()) {
        this.consume();
        items.push(this.parseEquality());
      }
      left = { and: items };
    }
    return left;
  }

  private parseEquality(): JsonLogicAst {
    let left = this.parseRelational();
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "===" ||
        this.peek().value === "!==" ||
        this.peek().value === "==" ||
        this.peek().value === "!=")
    ) {
      const op = this.consume().value;
      const right = this.parseRelational();
      left = { [op]: [left, right] };
    }
    return left;
  }

  private hasAnotherLetBindingAtCurrentDepth(): boolean {
    let bracketDepth = 0;
    let nestedLetDepth = 0;
    for (let idx = 1; ; idx++) {
      const tok = this.peek(idx);
      if (tok.kind === "eof") return false;
      if (tok.kind === "punct" && (tok.value === "(" || tok.value === "[" || tok.value === "{")) {
        bracketDepth += 1;
        continue;
      }
      if (tok.kind === "punct" && (tok.value === ")" || tok.value === "]" || tok.value === "}")) {
        if (bracketDepth === 0) return false;
        bracketDepth -= 1;
        continue;
      }
      if (bracketDepth > 0) continue;
      if (tok.kind === "ident" && tok.value === "let") {
        nestedLetDepth += 1;
        continue;
      }
      if (tok.kind === "ident" && tok.value === "in") {
        if (nestedLetDepth > 0) {
          nestedLetDepth -= 1;
          continue;
        }
        return false;
      }
      if (nestedLetDepth === 0 && tok.kind === "punct" && (tok.value === "," || tok.value === ";")) {
        const n1 = this.peek(idx + 1);
        const n2 = this.peek(idx + 2);
        if (
          n1.kind === "ident" &&
          !RESERVED_KEYWORDS.has(n1.value) &&
          n2.kind === "punct" &&
          n2.value === "="
        ) {
          return true;
        }
      }
    }
  }

  private parseRelational(): JsonLogicAst {
    let left = this.parseConcat();
    const t = this.peek();

    if (
      t.kind === "op" &&
      (t.value === "<" || t.value === "<=" || t.value === ">" || t.value === ">=")
    ) {
      const op = this.consume().value;
      const mid = this.parseConcat();
      // Support 3-operand chained range: 0 <= x <= 100, 0 < x < 100, 0 < x <= 100, 0 <= x < 100
      if (
        (op === "<" || op === "<=") &&
        this.peek().kind === "op" &&
        (this.peek().value === "<" || this.peek().value === "<=")
      ) {
        const op2 = this.consume().value;
        const high = this.parseConcat();
        if (op === op2) {
          return { [op]: [left, mid, high] };
        }
        return { and: [{ [op]: [left, mid] }, { [op2]: [mid, high] }] };
      }
      return { [op]: [left, mid] };
    }

    if (t.kind === "ident" && t.value === "in") {
      if (this.letBindingDepth > 0 && !this.hasAnotherLetBindingAtCurrentDepth()) {
        return left;
      }
      this.consume();
      const rhs = this.parseConcat();
      return { in: [left, rhs] };
    }

    if (
      t.kind === "ident" &&
      t.value === "not" &&
      this.peek(1).kind === "ident" &&
      this.peek(1).value === "in"
    ) {
      this.consume();
      this.consume();
      const rhs = this.parseConcat();
      return { "!": { in: [left, rhs] } };
    }

    return left;
  }

  private parseConcat(): JsonLogicAst {
    let left = this.parseAdditive();
    if (this.peek().kind === "op" && this.peek().value === "~") {
      const parts: JsonLogicAst[] = [left];
      while (this.peek().kind === "op" && this.peek().value === "~") {
        this.consume();
        parts.push(this.parseAdditive());
      }
      left = { cat: parts };
    }
    return left;
  }

  private parseAdditive(): JsonLogicAst {
    let left = this.parseMultiplicative();
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "+" || this.peek().value === "-")
    ) {
      const op = this.consume().value;
      if (op === "+") {
        const terms: JsonLogicAst[] = [left, this.parseMultiplicative()];
        while (this.peek().kind === "op" && this.peek().value === "+") {
          this.consume();
          terms.push(this.parseMultiplicative());
        }
        left = { "+": terms };
      } else {
        const right = this.parseMultiplicative();
        left = { "-": [left, right] };
      }
    }
    return left;
  }

  private parseMultiplicative(): JsonLogicAst {
    let left = this.parseUnary();
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "*" || this.peek().value === "/" || this.peek().value === "%")
    ) {
      const op = this.consume().value;
      if (op === "*") {
        const factors: JsonLogicAst[] = [left, this.parseUnary()];
        while (this.peek().kind === "op" && this.peek().value === "*") {
          this.consume();
          factors.push(this.parseUnary());
        }
        left = { "*": factors };
      } else {
        const right = this.parseUnary();
        left = { [op]: [left, right] };
      }
    }
    return left;
  }

  private parseUnary(): JsonLogicAst {
    const t = this.peek();
    if ((t.kind === "op" && t.value === "!") || (t.kind === "ident" && t.value === "not")) {
      this.consume();
      return { "!": this.parseUnary() };
    }
    if (t.kind === "op" && t.value === "!!") {
      this.consume();
      return { "!!": this.parseUnary() };
    }
    if (t.kind === "op" && t.value === "-") {
      this.consume();
      const operand = this.parseUnary();
      if (typeof operand === "number") {
        return -operand;
      }
      return { "-": [operand] };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): JsonLogicAst {
    let expr = this.parsePrimary();
    while (true) {
      if (this.matchPunct(".")) {
        const propTok = this.peek();
        if (propTok.kind !== "ident") {
          this.fail(`Expected property name after '.', got '${propTok.value || "EOF"}'`, propTok);
        }
        this.consume();
        if (
          expr &&
          typeof expr === "object" &&
          !Array.isArray(expr) &&
          typeof (expr as Readonly<Record<string, unknown>>)["var"] === "string"
        ) {
          const baseVar = (expr as Readonly<Record<string, string>>)["var"]!;
          expr = { var: baseVar ? `${baseVar}.${propTok.value}` : propTok.value };
        } else {
          expr = { get: [expr, propTok.value] };
        }
        continue;
      }
      if (this.matchPunct("[")) {
        const keyAst = this.parseExpr();
        this.expectPunct("]");
        expr = { get: [expr, keyAst] };
        continue;
      }
      break;
    }
    return expr;
  }

  private parsePrimary(): JsonLogicAst {
    const t = this.peek();

    if (t.kind === "number") {
      this.consume();
      return t.numValue!;
    }
    if (t.kind === "string") {
      this.consume();
      return t.value;
    }

    if (t.kind === "ident") {
      if (t.value === "true") {
        this.consume();
        return true;
      }
      if (t.value === "false") {
        this.consume();
        return false;
      }
      if (t.value === "null") {
        this.consume();
        return null;
      }
      if (t.value === "let") {
        return this.parseLet();
      }
      if (t.value === "if") {
        return this.parseIfThenElse();
      }
      if (RESERVED_KEYWORDS.has(t.value)) {
        this.fail(`Unexpected keyword '${t.value}'`, t);
      }
      this.consume();
      if (this.peek().kind === "punct" && this.peek().value === "(") {
        return this.parseFunctionCall(t.value, t);
      }
      return { var: t.value };
    }

    if (this.matchPunct("(")) {
      const savedDepth = this.letBindingDepth;
      this.letBindingDepth = 0;
      try {
        const inner = this.parseExpr();
        this.expectPunct(")");
        return inner;
      } finally {
        this.letBindingDepth = savedDepth;
      }
    }

    if (this.matchPunct("[")) {
      const savedDepth = this.letBindingDepth;
      this.letBindingDepth = 0;
      try {
        const items: JsonLogicAst[] = [];
        if (!this.matchPunct("]")) {
          while (true) {
            items.push(this.parseExpr());
            if (this.matchPunct(",")) {
              if (this.peek().kind === "punct" && this.peek().value === "]") break;
              continue;
            }
            break;
          }
          this.expectPunct("]");
        }
        return items;
      } finally {
        this.letBindingDepth = savedDepth;
      }
    }

    if (this.matchPunct("{")) {
      const savedDepth = this.letBindingDepth;
      this.letBindingDepth = 0;
      try {
        const props: Record<string, JsonLogicAst> = {};
        if (!this.matchPunct("}")) {
          while (true) {
            const keyTok = this.peek();
            let propKey: string;
            let isIdentKey = false;
            if (keyTok.kind === "ident") {
              propKey = this.consume().value;
              isIdentKey = true;
            } else if (keyTok.kind === "string") {
              propKey = this.consume().value;
            } else {
              this.fail(`Expected object property name, got '${keyTok.value || "EOF"}'`, keyTok);
            }

            if (this.matchPunct(":")) {
              props[propKey] = this.parseExpr();
            } else if (isIdentKey && !RESERVED_KEYWORDS.has(propKey)) {
              props[propKey] = { var: propKey };
            } else {
              this.fail(`Expected ':' after property '${propKey}'`, this.peek());
            }

            if (this.matchPunct(",")) {
              if (this.peek().kind === "punct" && this.peek().value === "}") break;
              continue;
            }
            break;
          }
          this.expectPunct("}");
        }
        return { obj: props };
      } finally {
        this.letBindingDepth = savedDepth;
      }
    }

    this.fail(`Unexpected token '${t.value || "EOF"}'`, t);
  }

  private tryReadLambdaParams(): readonly string[] | undefined {
    // 1. Single parameter: x => ...
    if (
      this.peek().kind === "ident" &&
      !RESERVED_KEYWORDS.has(this.peek().value) &&
      this.peek(1).kind === "punct" &&
      this.peek(1).value === "=>"
    ) {
      const p = this.consume().value;
      this.consume(); // =>
      return [p];
    }
    // 2. Parenthesized parameter list: (a, b) => ...
    if (this.peek().kind === "punct" && this.peek().value === "(") {
      const saved = this.pos;
      this.consume(); // (
      const params: string[] = [];
      let valid = true;
      if (!(this.peek().kind === "punct" && this.peek().value === ")")) {
        while (true) {
          const pt = this.peek();
          if (pt.kind !== "ident" || RESERVED_KEYWORDS.has(pt.value)) {
            valid = false;
            break;
          }
          params.push(this.consume().value);
          if (this.matchPunct(",")) continue;
          break;
        }
      }
      if (valid && this.matchPunct(")") && this.matchPunct("=>")) {
        return params;
      }
      this.pos = saved;
    }
    return undefined;
  }

  private parseLambdaOrExpr(targetScopeVars: readonly string[]): JsonLogicAst {
    const lambdaParams = this.tryReadLambdaParams();
    const rawBody = this.parseExpr();
    if (!lambdaParams || lambdaParams.length === 0) {
      return rawBody;
    }

    const hasInnerHof = astContainsItemScopedHof(rawBody);
    if (hasInnerHof) {
      // Bind non-identical lambda param names via `let` so inner HOFs overwriting `item` cannot shadow outer lambda vars
      const letBindings: Record<string, JsonLogicAst> = {};
      for (let idx = 0; idx < lambdaParams.length; idx++) {
        const userParam = lambdaParams[idx]!;
        const targetVar = targetScopeVars[idx];
        if (targetVar && userParam !== targetVar) {
          letBindings[userParam] = { var: targetVar };
        }
      }
      if (Object.keys(letBindings).length > 0) {
        return { let: [letBindings, rawBody] };
      }
      return rawBody;
    }

    const renameMap: Record<string, string> = {};
    for (let idx = 0; idx < lambdaParams.length; idx++) {
      const userParam = lambdaParams[idx]!;
      const targetVar = targetScopeVars[idx];
      if (targetVar && userParam !== targetVar) {
        renameMap[userParam] = targetVar;
      }
    }
    return Object.keys(renameMap).length > 0
      ? renameLambdaVarsInAst(rawBody, renameMap)
      : rawBody;
  }

  private parseFunctionCall(fnName: string, fnTok: Token): JsonLogicAst {
    if (!ALLOWED_CALL_OPERATORS.has(fnName)) {
      this.fail(`Unknown USM expression function '${fnName}'`, fnTok);
    }
    this.expectPunct("(");
    const savedDepth = this.letBindingDepth;
    this.letBindingDepth = 0;
    const args: JsonLogicAst[] = [];
    try {
      if (!this.matchPunct(")")) {
        let argIdx = 0;
        while (true) {
          args.push(this.parseCallArg(fnName, argIdx));
          argIdx += 1;
          if (this.matchPunct(",")) {
            if (this.peek().kind === "punct" && this.peek().value === ")") break;
            continue;
          }
          break;
        }
        this.expectPunct(")");
      }
    } finally {
      this.letBindingDepth = savedDepth;
    }

    if (fnName === "var") {
      if (args.length === 1 && typeof args[0] === "string") {
        return { var: args[0] };
      }
      return { var: args };
    }

    if (fnName === "useRule" || fnName === "useDecision") {
      if (typeof args[0] !== "string") {
        this.fail(`${fnName}(...) requires a string reference as its first argument`, fnTok);
      }
      const rawWith = args[1];
      let withMap: JsonObj = {};
      if (rawWith && typeof rawWith === "object" && !Array.isArray(rawWith)) {
        const wObj = rawWith as Readonly<Record<string, unknown>>;
        if (wObj["obj"] && typeof wObj["obj"] === "object" && !Array.isArray(wObj["obj"])) {
          withMap = wObj["obj"] as JsonObj;
        }
      }
      return fnName === "useRule"
        ? ({ $useRule: args[0], with: withMap } as unknown as JsonLogicAst)
        : ({ $useDecision: args[0], with: withMap } as unknown as JsonLogicAst);
    }

    if (fnName === "applyCaps" && args.length === 1) {
      const a0 = args[0];
      if (a0 && typeof a0 === "object" && !Array.isArray(a0)) {
        const a0Obj = a0 as Readonly<Record<string, unknown>>;
        if (a0Obj["obj"] && typeof a0Obj["obj"] === "object" && !Array.isArray(a0Obj["obj"])) {
          return { applyCaps: a0Obj["obj"] as JsonLogicAst };
        }
      }
    }

    if (fnName === "updateByKey" && args.length >= 4) {
      const a3 = args[3];
      if (a3 && typeof a3 === "object" && !Array.isArray(a3)) {
        const a3Obj = a3 as Readonly<Record<string, unknown>>;
        if (a3Obj["obj"] && typeof a3Obj["obj"] === "object" && !Array.isArray(a3Obj["obj"])) {
          return {
            updateByKey: [args[0]!, args[1]!, args[2]!, a3Obj["obj"] as JsonLogicAst]
          };
        }
      }
    }

    return { [fnName]: args };
  }

  private parseCallArg(fnName: string, argIdx: number): JsonLogicAst {
    if (
      argIdx === 1 &&
      (fnName === "map" ||
        fnName === "flatMap" ||
        fnName === "filter" ||
        fnName === "find" ||
        fnName === "all" ||
        fnName === "every" ||
        fnName === "some" ||
        fnName === "none" ||
        fnName === "distinct" ||
        fnName === "sortBy")
    ) {
      return this.parseLambdaOrExpr(["item", "index"]);
    }
    if ((argIdx === 1 || argIdx === 2) && fnName === "fromEntries") {
      return this.parseLambdaOrExpr(["item", "index"]);
    }
    if (argIdx === 1 && fnName === "reduce") {
      return this.parseLambdaOrExpr(["acc", "item", "index"]);
    }
    if (fnName === "groupBy") {
      if (argIdx === 1) return this.parseLambdaOrExpr(["item", "index"]);
      if (argIdx === 2) return this.parseLambdaOrExpr(["groupKey", "items", "count"]);
    }
    return this.parseExpr();
  }
}

export function parseUsmExpression(source: string, location?: string): JsonLogicAst {
  const body = FORMULA_PREFIX_RE.test(source) ? source.replace(/^=\s*/, "") : source;
  if (!body.trim()) {
    throw new SkeletonCompileError(
      "INVALID_EXPRESSION_SYNTAX",
      "Empty formula expression after '='",
      location
    );
  }
  const tokens = tokenizeExpression(body, location);
  return new ExpressionParser(tokens, location).parseRoot();
}

export function desugarJsonLogicInput(raw: unknown, location?: string): JsonLogicAst {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    if (isFormulaString(raw)) {
      return parseUsmExpression(raw, location);
    }
    if (raw.startsWith("\\=")) {
      return raw.slice(1);
    }
    return raw;
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw.map((item, idx) =>
      desugarJsonLogicInput(item, location ? `${location}[${idx}]` : undefined)
    );
  }
  if (typeof raw === "object") {
    const obj = raw as JsonObj;
    if (typeof obj["$useRule"] === "string" || typeof obj["$useDecision"] === "string") {
      const rawWith = obj["with"];
      const nextWith: Record<string, unknown> = {};
      if (rawWith && typeof rawWith === "object" && !Array.isArray(rawWith)) {
        for (const [k, v] of Object.entries(rawWith as JsonObj)) {
          nextWith[k] = desugarJsonLogicInput(v, location ? `${location}.with.${k}` : undefined);
        }
      }
      return {
        ...obj,
        ...(rawWith !== undefined ? { with: nextWith } : {})
      } as unknown as JsonLogicAst;
    }

    const op = Object.keys(obj)[0];
    if (op === "evalFindings" && obj["evalFindings"] && typeof obj["evalFindings"] === "object" && !Array.isArray(obj["evalFindings"])) {
      const spec = obj["evalFindings"] as JsonObj;
      const nextSpec: Record<string, unknown> = {};
      for (const [sk, sv] of Object.entries(spec)) {
        if (sk === "rules" && Array.isArray(sv)) {
          nextSpec["rules"] = sv.map((rItem, rIdx) => {
            if (!rItem || typeof rItem !== "object" || Array.isArray(rItem)) return rItem;
            const rObj = rItem as JsonObj;
            const rLoc = location ? `${location}.evalFindings.rules[${String(rObj["id"] ?? rIdx)}]` : undefined;
            const nextRule: Record<string, unknown> = {};
            for (const [rk, rv] of Object.entries(rObj)) {
              nextRule[rk] = rk === "id" ? rv : desugarJsonLogicInput(rv, rLoc ? `${rLoc}.${rk}` : undefined);
            }
            return nextRule;
          });
        } else {
          nextSpec[sk] = desugarJsonLogicInput(sv, location ? `${location}.evalFindings.${sk}` : undefined);
        }
      }
      return { evalFindings: nextSpec as unknown as JsonLogicAst };
    }

    const out: Record<string, JsonLogicAst> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = desugarJsonLogicInput(v, location ? `${location}.${k}` : undefined);
    }
    return out;
  }
  return null;
}

// ============================================================================
// AST -> USM Formula Pretty-Printer / Decompiler & Manifest Compactor
// ============================================================================

export interface DecompileExprOptions {
  readonly maxInlineLength?: number;
}

const PREC_LOWEST = 1; // let, if
const PREC_COALESCE = 3;
const PREC_OR = 4;
const PREC_AND = 5;
const PREC_EQ = 6;
const PREC_REL = 7;
const PREC_CAT = 8;
const PREC_ADD = 9;
const PREC_MUL = 10;
const PREC_UNARY = 11;
const PREC_POSTFIX = 12;

function isSafeVarPath(varPath: string): boolean {
  if (!varPath) return false;
  const segs = varPath.split(".");
  if (RESERVED_KEYWORDS.has(segs[0]!)) return false;
  return segs.every((s) => SAFE_IDENT_RE.test(s));
}

function formatObjectKey(k: string): string {
  return SAFE_IDENT_RE.test(k) ? k : JSON.stringify(k);
}

function indentLines(text: string, spaces = 2): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((ln, idx) => (idx === 0 ? ln : `${pad}${ln}`))
    .join("\n");
}

function wrapParens(inner: string, childPrec: number, requiredPrec: number, strictRight = false): string {
  const needs = strictRight ? childPrec <= requiredPrec : childPrec < requiredPrec;
  return needs ? `(${inner})` : inner;
}

interface PrintedExpr {
  readonly code: string;
  readonly prec: number;
  readonly isVarChain?: boolean;
}

function printAst(node: JsonLogicAst, maxLine = 92): PrintedExpr {
  if (node === null || node === undefined) {
    return { code: "null", prec: PREC_POSTFIX };
  }
  if (typeof node === "boolean" || typeof node === "number") {
    return { code: String(node), prec: typeof node === "number" && node < 0 ? PREC_UNARY : PREC_POSTFIX };
  }
  if (typeof node === "string") {
    return { code: JSON.stringify(node), prec: PREC_POSTFIX };
  }
  if (Array.isArray(node)) {
    if (node.length === 0) return { code: "[]", prec: PREC_POSTFIX };
    const items = node.map((it) => printAst(it, maxLine).code);
    const inline = `[${items.join(", ")}]`;
    if (!inline.includes("\n") && inline.length <= maxLine) {
      return { code: inline, prec: PREC_POSTFIX };
    }
    const multi = `[\n${items.map((s) => `  ${indentLines(s, 2)}`).join(",\n")}\n]`;
    return { code: multi, prec: PREC_POSTFIX };
  }

  const obj = node as Readonly<Record<string, unknown>>;
  if (typeof obj["$useRule"] === "string" || typeof obj["$useDecision"] === "string") {
    const fn = typeof obj["$useRule"] === "string" ? "useRule" : "useDecision";
    const ref = String(obj["$useRule"] ?? obj["$useDecision"]);
    const withMap = (obj["with"] as Readonly<Record<string, JsonLogicAst>> | undefined) ?? {};
    const withPrinted = printPlainObjectMap(withMap, maxLine);
    return {
      code: `${fn}(${JSON.stringify(ref)}, ${withPrinted})`,
      prec: PREC_POSTFIX
    };
  }

  const keys = Object.keys(obj);
  if (keys.length === 0) {
    return { code: "{}", prec: PREC_POSTFIX };
  }
  const op = keys[0]!;
  const rawArgs = obj[op] as JsonLogicAst;

  if (op === "var") {
    if (typeof rawArgs === "string") {
      if (isSafeVarPath(rawArgs)) {
        return { code: rawArgs, prec: PREC_POSTFIX, isVarChain: true };
      }
      return { code: `var(${JSON.stringify(rawArgs)})`, prec: PREC_POSTFIX };
    }
    if (Array.isArray(rawArgs)) {
      if (rawArgs.length === 1 && typeof rawArgs[0] === "string" && isSafeVarPath(rawArgs[0])) {
        return { code: rawArgs[0], prec: PREC_POSTFIX, isVarChain: true };
      }
      const printedArgs = rawArgs.map((a) => printAst(a, maxLine).code);
      return { code: `var(${printedArgs.join(", ")})`, prec: PREC_POSTFIX };
    }
    return { code: `var(${printAst(rawArgs, maxLine).code})`, prec: PREC_POSTFIX };
  }

  if (op === "let" && Array.isArray(rawArgs)) {
    const rawBindings = (rawArgs[0] ?? {}) as Readonly<Record<string, JsonLogicAst>>;
    const body = printAst(rawArgs[1] ?? null, maxLine).code;
    const entries = Object.entries(rawBindings);
    if (entries.length === 0) {
      return printAst(rawArgs[1] ?? null, maxLine);
    }
    const bindLines = entries.map(([k, v], idx) => {
      const pvNode = printAst(v, maxLine);
      const isLast = idx === entries.length - 1;
      const pv =
        isLast && pvNode.prec <= PREC_REL && /\bin\b/.test(pvNode.code)
          ? `(${pvNode.code})`
          : pvNode.code;
      return `${k} = ${pv}`;
    });
    const inline = `let ${bindLines.join(", ")} in ${body}`;
    if (entries.length === 1 && !inline.includes("\n") && inline.length <= maxLine) {
      return { code: inline, prec: PREC_LOWEST };
    }
    const formattedBinds = bindLines.map((b) => `  ${indentLines(b, 2)}`).join(",\n");
    return {
      code: `let\n${formattedBinds}\nin ${body}`,
      prec: PREC_LOWEST
    };
  }

  if ((op === "if" || op === "?:") && Array.isArray(rawArgs) && rawArgs.length >= 2) {
    const list = [...rawArgs];
    if (list.length % 2 === 0) list.push(null);
    const cond0 = printAst(list[0]!, maxLine).code;
    const then0 = printAst(list[1]!, maxLine).code;
    if (list.length === 3) {
      const else0 = printAst(list[2]!, maxLine).code;
      const inline = `if ${cond0} then ${then0} else ${else0}`;
      if (!inline.includes("\n") && inline.length <= maxLine) {
        return { code: inline, prec: PREC_LOWEST };
      }
    }
    const segments: string[] = [];
    for (let i = 0; i < list.length - 1; i += 2) {
      const c = printAst(list[i]!, maxLine).code;
      const t = printAst(list[i + 1]!, maxLine).code;
      const kw = i === 0 ? "if" : "else if";
      if (!c.includes("\n") && !t.includes("\n") && `${kw} ${c} then ${t}`.length <= maxLine) {
        segments.push(`${kw} ${c} then ${t}`);
      } else {
        segments.push(`${kw} ${c} then\n  ${indentLines(t, 2)}`);
      }
    }
    const finalElse = printAst(list[list.length - 1]!, maxLine).code;
    if (!finalElse.includes("\n") && `else ${finalElse}`.length <= maxLine) {
      segments.push(`else ${finalElse}`);
    } else {
      segments.push(`else\n  ${indentLines(finalElse, 2)}`);
    }
    return { code: segments.join("\n"), prec: PREC_LOWEST };
  }

  if (op === "obj" && rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return {
      code: printPlainObjectMap(rawArgs as Readonly<Record<string, JsonLogicAst>>, maxLine),
      prec: PREC_POSTFIX
    };
  }

  if (op === "applyCaps" && rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    const specMap = rawArgs as Readonly<Record<string, JsonLogicAst>>;
    if (!Object.hasOwn(specMap, "obj") && !Object.hasOwn(specMap, "var")) {
      return {
        code: `applyCaps(${printPlainObjectMap(specMap, maxLine)})`,
        prec: PREC_POSTFIX
      };
    }
  }

  if (op === "updateByKey" && Array.isArray(rawArgs) && rawArgs.length >= 4) {
    const p0 = printAst(rawArgs[0]!, maxLine).code;
    const p1 = printAst(rawArgs[1]!, maxLine).code;
    const p2 = printAst(rawArgs[2]!, maxLine).code;
    const patch = rawArgs[3];
    const p3 =
      patch && typeof patch === "object" && !Array.isArray(patch)
        ? printPlainObjectMap(patch as Readonly<Record<string, JsonLogicAst>>, maxLine)
        : printAst(patch ?? null, maxLine).code;
    return {
      code: formatCall("updateByKey", [p0, p1, p2, p3], maxLine),
      prec: PREC_POSTFIX
    };
  }

  const argsList: readonly JsonLogicAst[] = Array.isArray(rawArgs) ? rawArgs : [rawArgs];

  // Postfix get: target[key] or (nonVarTarget).prop
  if (op === "get" && argsList.length === 2) {
    const targetP = printAst(argsList[0]!, maxLine);
    const keyNode = argsList[1]!;
    const targetCode = wrapParens(targetP.code, targetP.prec, PREC_POSTFIX);
    if (typeof keyNode === "string" && SAFE_IDENT_RE.test(keyNode) && !targetP.isVarChain) {
      return { code: `${targetCode}.${keyNode}`, prec: PREC_POSTFIX };
    }
    const keyP = printAst(keyNode, maxLine);
    return { code: `${targetCode}[${keyP.code}]`, prec: PREC_POSTFIX };
  }

  // Unary !, !!, -
  if (op === "!" && argsList.length === 1) {
    const innerNode = argsList[0]!;
    if (
      innerNode &&
      typeof innerNode === "object" &&
      !Array.isArray(innerNode) &&
      Object.keys(innerNode)[0] === "in"
    ) {
      const inArgs = (innerNode as Readonly<Record<string, JsonLogicAst>>)["in"];
      if (Array.isArray(inArgs) && inArgs.length === 2) {
        const l = printAst(inArgs[0]!, maxLine);
        const r = printAst(inArgs[1]!, maxLine);
        return {
          code: `${wrapParens(l.code, l.prec, PREC_REL, true)} not in ${wrapParens(r.code, r.prec, PREC_REL, true)}`,
          prec: PREC_REL
        };
      }
    }
    const inner = printAst(innerNode, maxLine);
    return { code: `!${wrapParens(inner.code, inner.prec, PREC_UNARY)}`, prec: PREC_UNARY };
  }
  if (op === "!!" && argsList.length === 1) {
    const inner = printAst(argsList[0]!, maxLine);
    return { code: `!!${wrapParens(inner.code, inner.prec, PREC_UNARY)}`, prec: PREC_UNARY };
  }
  if (op === "-" && argsList.length === 1) {
    const inner = printAst(argsList[0]!, maxLine);
    return { code: `-${wrapParens(inner.code, inner.prec, PREC_UNARY)}`, prec: PREC_UNARY };
  }

  // Associative n-ary infix operators
  const nAryInfix: Readonly<Record<string, { readonly sym: string; readonly prec: number }>> = {
    coalesce: { sym: "??", prec: PREC_COALESCE },
    or: { sym: "||", prec: PREC_OR },
    and: { sym: "&&", prec: PREC_AND },
    cat: { sym: "~", prec: PREC_CAT },
    "+": { sym: "+", prec: PREC_ADD },
    "*": { sym: "*", prec: PREC_MUL }
  };
  if (Object.hasOwn(nAryInfix, op) && argsList.length >= 2) {
    const { sym, prec } = nAryInfix[op]!;
    const parts = argsList.map((a) => {
      const aObj = a && typeof a === "object" && !Array.isArray(a) ? (a as JsonObj) : undefined;
      const sameNestedOp = aObj && Object.keys(aObj)[0] === op;
      const p = printAst(a, maxLine);
      return sameNestedOp ? `(${p.code})` : wrapParens(p.code, p.prec, prec, true);
    });
    const inline = parts.join(` ${sym} `);
    if (!inline.includes("\n") && inline.length <= maxLine) {
      return { code: inline, prec };
    }
    return {
      code: parts.join(`\n${sym} `),
      prec
    };
  }

  // Chained 3-arg < or <=
  if ((op === "<" || op === "<=") && argsList.length === 3) {
    const p0 = printAst(argsList[0]!, maxLine);
    const p1 = printAst(argsList[1]!, maxLine);
    const p2 = printAst(argsList[2]!, maxLine);
    return {
      code: `${wrapParens(p0.code, p0.prec, PREC_REL, true)} ${op} ${wrapParens(p1.code, p1.prec, PREC_REL, true)} ${op} ${wrapParens(p2.code, p2.prec, PREC_REL, true)}`,
      prec: PREC_REL
    };
  }

  // Binary infix operators
  const binaryInfix: Readonly<Record<string, { readonly sym: string; readonly prec: number; readonly nonAssoc?: boolean }>> = {
    "===": { sym: "===", prec: PREC_EQ, nonAssoc: true },
    "!==": { sym: "!==", prec: PREC_EQ, nonAssoc: true },
    "==": { sym: "==", prec: PREC_EQ, nonAssoc: true },
    "!=": { sym: "!=", prec: PREC_EQ, nonAssoc: true },
    "<": { sym: "<", prec: PREC_REL, nonAssoc: true },
    "<=": { sym: "<=", prec: PREC_REL, nonAssoc: true },
    ">": { sym: ">", prec: PREC_REL, nonAssoc: true },
    ">=": { sym: ">=", prec: PREC_REL, nonAssoc: true },
    in: { sym: "in", prec: PREC_REL, nonAssoc: true },
    "-": { sym: "-", prec: PREC_ADD },
    "/": { sym: "/", prec: PREC_MUL },
    "%": { sym: "%", prec: PREC_MUL }
  };
  if (Object.hasOwn(binaryInfix, op) && argsList.length === 2) {
    const { sym, prec, nonAssoc } = binaryInfix[op]!;
    const l = printAst(argsList[0]!, maxLine);
    const r = printAst(argsList[1]!, maxLine);
    const lStr = wrapParens(l.code, l.prec, prec, Boolean(nonAssoc));
    const rStr = wrapParens(r.code, r.prec, prec, true);
    return { code: `${lStr} ${sym} ${rStr}`, prec };
  }

  // Fallback to standard function call op(arg1, arg2, ...)
  if (ALLOWED_CALL_OPERATORS.has(op)) {
    const printedArgs = argsList.map((a) => printAst(a, maxLine).code);
    return {
      code: formatCall(op, printedArgs, maxLine),
      prec: PREC_POSTFIX
    };
  }

  throw new Error(`Cannot decompile unsupported JsonLogic operator '${op}'`);
}

function printPlainObjectMap(
  map: Readonly<Record<string, JsonLogicAst>>,
  maxLine: number
): string {
  const entries = Object.entries(map);
  if (entries.length === 0) return "{}";
  const pairs = entries.map(([k, v]) => `${formatObjectKey(k)}: ${printAst(v, maxLine).code}`);
  const inline = `{ ${pairs.join(", ")} }`;
  if (!inline.includes("\n") && inline.length <= maxLine) {
    return inline;
  }
  return `{\n${pairs.map((p) => `  ${indentLines(p, 2)}`).join(",\n")}\n}`;
}

function formatCall(fnName: string, printedArgs: readonly string[], maxLine: number): string {
  const inline = `${fnName}(${printedArgs.join(", ")})`;
  if (!inline.includes("\n") && inline.length <= maxLine) {
    return inline;
  }
  return `${fnName}(\n${printedArgs.map((a) => `  ${indentLines(a, 2)}`).join(",\n")}\n)`;
}

export function decompileJsonLogicToExpr(
  ast: JsonLogicAst,
  options?: DecompileExprOptions
): string {
  const maxLine = options?.maxInlineLength ?? 140;
  const printed = printAst(ast, maxLine);
  return `= ${printed.code}`;
}

function isAstWorthCompacting(raw: unknown): boolean {
  if (raw === null || raw === undefined || typeof raw !== "object") return false;
  if (Array.isArray(raw)) {
    return raw.some(isAstWorthCompacting);
  }
  return Object.keys(raw as JsonObj).length > 0;
}

function compactExprSlot(
  raw: unknown,
  counter: { count: number },
  maxLine = 92
): unknown {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return raw;
  }
  if (!isAstWorthCompacting(raw)) return raw;

  if (!Array.isArray(raw)) {
    const obj = raw as JsonObj;
    const op = Object.keys(obj)[0];
    if (
      op === "evalFindings" &&
      obj["evalFindings"] &&
      typeof obj["evalFindings"] === "object" &&
      !Array.isArray(obj["evalFindings"])
    ) {
      const spec = obj["evalFindings"] as JsonObj;
      const nextSpec: Record<string, unknown> = {};
      for (const [sk, sv] of Object.entries(spec)) {
        if (sk === "rules" && Array.isArray(sv)) {
          nextSpec["rules"] = sv.map((rItem) => {
            if (!rItem || typeof rItem !== "object" || Array.isArray(rItem)) return rItem;
            const rObj = rItem as JsonObj;
            const nextRule: Record<string, unknown> = {};
            for (const [rk, rv] of Object.entries(rObj)) {
              nextRule[rk] = rk === "id" ? rv : compactExprSlot(rv, counter, maxLine);
            }
            return nextRule;
          });
        } else {
          nextSpec[sk] = compactExprSlot(sv, counter, maxLine);
        }
      }
      return { evalFindings: nextSpec };
    }
    // Note: if an expression contains a nested evalFindings inside a `let`, compact the `let` bindings individually and keep `evalFindings` structured!
    if (op === "let" && Array.isArray(obj["let"]) && containsEvalFindings(obj)) {
      const list = obj["let"] as readonly unknown[];
      const rawBinds = (list[0] ?? {}) as JsonObj;
      const nextBinds: Record<string, unknown> = {};
      for (const [bk, bv] of Object.entries(rawBinds)) {
        nextBinds[bk] = compactExprSlot(bv, counter, maxLine);
      }
      return {
        let: [nextBinds, compactExprSlot(list[1], counter, maxLine)]
      };
    }
  }

  try {
    const formula = decompileJsonLogicToExpr(raw as JsonLogicAst, { maxInlineLength: maxLine });
    // Self-verify parse succeeds before replacing!
    parseUsmExpression(formula);
    counter.count += 1;
    return formula;
  } catch {
    return raw;
  }
}

function containsEvalFindings(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsEvalFindings);
  const obj = node as JsonObj;
  if (Object.hasOwn(obj, "evalFindings")) return true;
  return Object.values(obj).some(containsEvalFindings);
}

export function compactUsmManifest(
  doc: JsonObj,
  maxInlineLength = 140
): { readonly compacted: JsonObj; readonly convertedCount: number } {
  const counter = { count: 0 };
  const clone = structuredClone(doc) as Record<string, unknown>;
  const kind = String(clone["kind"] ?? "");

  if (kind === "RuleLibrary") {
    const rules = (clone["rules"] as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const rDef of Object.values(rules)) {
      if (rDef && typeof rDef === "object" && rDef["logic"] !== undefined) {
        rDef["logic"] = compactExprSlot(rDef["logic"], counter, maxInlineLength);
      }
    }
    const tables = (clone["decisionTables"] as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const tDef of Object.values(tables)) {
      compactDecisionTableInPlace(tDef, counter, maxInlineLength);
    }
  } else if (kind === "BackendModule") {
    compactBackendModuleInPlace(clone, counter, maxInlineLength);
  } else if (kind === "FrontendModule") {
    compactFrontendModuleInPlace(clone, counter, maxInlineLength);
  } else if (kind === "VerificationSuite") {
    compactVerificationSuiteInPlace(clone, counter, maxInlineLength);
  }

  return { compacted: clone as JsonObj, convertedCount: counter.count };
}

function compactDecisionTableInPlace(
  tDef: Record<string, unknown>,
  counter: { count: number },
  maxLine: number
): void {
  if (!tDef || typeof tDef !== "object") return;
  if (tDef["defaultResult"] !== undefined) {
    tDef["defaultResult"] = compactExprSlot(tDef["defaultResult"], counter, maxLine);
  }
  const inputs = tDef["inputs"];
  if (inputs && typeof inputs === "object" && !Array.isArray(inputs)) {
    for (const col of Object.values(inputs as Record<string, Record<string, unknown>>)) {
      if (col && typeof col === "object" && col["expr"] !== undefined) {
        col["expr"] = compactExprSlot(col["expr"], counter, maxLine);
      }
    }
  }
  const rows = tDef["rows"];
  if (Array.isArray(rows)) {
    for (const r of rows) {
      if (r && typeof r === "object" && (r as Record<string, unknown>)["then"] !== undefined) {
        const rRec = r as Record<string, unknown>;
        rRec["then"] = compactExprSlot(rRec["then"], counter, maxLine);
      }
    }
  }
}

function compactEffectsInPlace(
  effects: unknown,
  counter: { count: number },
  maxLine: number
): void {
  if (!Array.isArray(effects)) return;
  for (const eff of effects) {
    if (!eff || typeof eff !== "object" || Array.isArray(eff)) continue;
    const e = eff as Record<string, unknown>;
    for (const mapKey of ["assign", "payload", "params", "query", "headers", "workbookPatch", "data"]) {
      const m = e[mapKey];
      if (m && typeof m === "object" && !Array.isArray(m)) {
        if (isJsonLogicOperatorMap(m as JsonObj)) {
          e[mapKey] = compactExprSlot(m, counter, maxLine);
        } else {
          const rec = m as Record<string, unknown>;
          for (const [fk, fv] of Object.entries(rec)) {
            rec[fk] = compactExprSlot(fv, counter, maxLine);
          }
        }
      }
    }
    for (const exprKey of ["targetId", "value", "filename", "when", "condition"]) {
      if (e[exprKey] !== undefined) {
        e[exprKey] = compactExprSlot(e[exprKey], counter, maxLine);
      }
    }
  }
}

function isJsonLogicOperatorMap(obj: JsonObj): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    return typeof obj["$useRule"] === "string" || typeof obj["$useDecision"] === "string";
  }
  const k = keys[0]!;
  return (
    k === "var" ||
    k === "let" ||
    k === "if" ||
    k === "obj" ||
    k === "and" ||
    k === "or" ||
    k === "!" ||
    k === "!!" ||
    k === "===" ||
    k === "!==" ||
    k === "==" ||
    k === "!=" ||
    k === "<" ||
    k === "<=" ||
    k === ">" ||
    k === ">=" ||
    k === "+" ||
    k === "-" ||
    k === "*" ||
    k === "/" ||
    k === "%" ||
    k === "in" ||
    ALLOWED_CALL_OPERATORS.has(k)
  );
}

function compactMapValuesInPlace(
  mapVal: unknown,
  counter: { count: number },
  maxLine: number
): void {
  if (!mapVal || typeof mapVal !== "object" || Array.isArray(mapVal)) return;
  const rec = mapVal as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    rec[k] = compactExprSlot(v, counter, maxLine);
  }
}

function compactTransitionInPlace(
  tObj: Record<string, unknown>,
  counter: { count: number },
  maxLine: number
): void {
  if (tObj["guard"] !== undefined && typeof tObj["guard"] !== "string") {
    tObj["guard"] = compactExprSlot(tObj["guard"], counter, maxLine);
  }
  if (tObj["when"] !== undefined && typeof tObj["when"] !== "string") {
    tObj["when"] = compactExprSlot(tObj["when"], counter, maxLine);
  }
  compactMapValuesInPlace(tObj["computed"], counter, maxLine);
  if (Array.isArray(tObj["invariants"])) {
    for (const inv of tObj["invariants"]) {
      if (inv && typeof inv === "object" && !Array.isArray(inv)) {
        const invRec = inv as Record<string, unknown>;
        for (const ik of ["assert", "rule", "check"]) {
          if (invRec[ik] !== undefined && typeof invRec[ik] !== "string") {
            invRec[ik] = compactExprSlot(invRec[ik], counter, maxLine);
          }
        }
      }
    }
  }
  compactEffectsInPlace(tObj["effects"], counter, maxLine);
  const onSuccess = tObj["onSuccess"];
  if (onSuccess && typeof onSuccess === "object" && !Array.isArray(onSuccess)) {
    const osRec = onSuccess as Record<string, unknown>;
    if (osRec["decide"] && typeof osRec["decide"] === "object" && !Array.isArray(osRec["decide"])) {
      compactDecideInPlace(osRec["decide"] as Record<string, unknown>, counter, maxLine);
    }
  }
  const decide = tObj["decide"];
  if (decide && typeof decide === "object" && !Array.isArray(decide)) {
    compactDecideInPlace(decide as Record<string, unknown>, counter, maxLine);
  }
}

function compactDecideInPlace(
  dRec: Record<string, unknown>,
  counter: { count: number },
  maxLine: number
): void {
  if (dRec["expr"] !== undefined) {
    dRec["expr"] = compactExprSlot(dRec["expr"], counter, maxLine);
  }
  if (dRec["with"] && typeof dRec["with"] === "object" && !Array.isArray(dRec["with"])) {
    compactMapValuesInPlace(dRec["with"], counter, maxLine);
  }
  const branches = dRec["branches"];
  if (branches && typeof branches === "object" && !Array.isArray(branches)) {
    for (const br of Object.values(branches as Record<string, Record<string, unknown>>)) {
      if (br && typeof br === "object") {
        compactMapValuesInPlace(br["computed"], counter, maxLine);
        compactEffectsInPlace(br["effects"], counter, maxLine);
      }
    }
  }
}

function compactStateNodesMapInPlace(
  states: Record<string, Record<string, unknown>> | undefined,
  counter: { count: number },
  maxLine: number
): void {
  if (!states || typeof states !== "object") return;
  for (const st of Object.values(states)) {
    if (!st || typeof st !== "object") continue;
    compactEffectsInPlace(st["entryEffects"], counter, maxLine);
    compactEffectsInPlace(st["entry"], counter, maxLine);
    if (Array.isArray(st["invariants"])) {
      for (const inv of st["invariants"]) {
        if (inv && typeof inv === "object") {
          const invRec = inv as Record<string, unknown>;
          for (const ik of ["assert", "rule", "check"]) {
            if (invRec[ik] !== undefined && typeof invRec[ik] !== "string") {
              invRec[ik] = compactExprSlot(invRec[ik], counter, maxLine);
            }
          }
        }
      }
    }
    if (Array.isArray(st["always"])) {
      for (const alw of st["always"]) {
        if (alw && typeof alw === "object") {
          compactTransitionInPlace(alw as Record<string, unknown>, counter, maxLine);
        }
      }
    }
    const onMap = (st["on"] as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const tr of Object.values(onMap)) {
      if (tr && typeof tr === "object") {
        compactTransitionInPlace(tr, counter, maxLine);
      }
    }
    if (st["states"] && typeof st["states"] === "object" && !Array.isArray(st["states"])) {
      compactStateNodesMapInPlace(
        st["states"] as Record<string, Record<string, unknown>>,
        counter,
        maxLine
      );
    }
  }
}

function compactStateMachineInPlace(
  sm: Record<string, unknown> | undefined,
  counter: { count: number },
  maxLine: number
): void {
  if (!sm || typeof sm !== "object") return;
  for (const createKey of ["onCreate", "createCommand"]) {
    if (sm[createKey] && typeof sm[createKey] === "object") {
      compactTransitionInPlace(sm[createKey] as Record<string, unknown>, counter, maxLine);
    }
  }
  compactStateNodesMapInPlace(
    sm["states"] as Record<string, Record<string, unknown>> | undefined,
    counter,
    maxLine
  );
}

function compactRulesBlockInPlace(
  rules: Record<string, unknown> | undefined,
  counter: { count: number },
  maxLine: number
): void {
  if (!rules || typeof rules !== "object") return;
  for (const mapName of ["guards", "accessPolicies", "derivations"]) {
    const grp = rules[mapName];
    if (grp && typeof grp === "object" && !Array.isArray(grp)) {
      const rec = grp as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) {
        rec[k] = compactExprSlot(v, counter, maxLine);
      }
    }
  }
  const invs = rules["invariants"];
  if (invs && typeof invs === "object" && !Array.isArray(invs)) {
    for (const inv of Object.values(invs as Record<string, Record<string, unknown>>)) {
      if (!inv || typeof inv !== "object") continue;
      for (const ik of ["assert", "check"]) {
        if (inv[ik] !== undefined) inv[ik] = compactExprSlot(inv[ik], counter, maxLine);
      }
      if (inv["rule"] !== undefined && typeof inv["rule"] !== "string") {
        inv["rule"] = compactExprSlot(inv["rule"], counter, maxLine);
      }
    }
  }
  const fps = rules["fieldPolicies"];
  if (fps && typeof fps === "object" && !Array.isArray(fps)) {
    for (const fp of Object.values(fps as Record<string, Record<string, unknown>>)) {
      if (!fp || typeof fp !== "object") continue;
      for (const fpk of ["visibleWhen", "editableWhen", "requiredWhen", "validWhen"]) {
        if (fp[fpk] !== undefined) fp[fpk] = compactExprSlot(fp[fpk], counter, maxLine);
      }
    }
  }
  const rps = rules["readPolicies"];
  if (rps && typeof rps === "object" && !Array.isArray(rps)) {
    for (const rp of Object.values(rps as Record<string, Record<string, unknown>>)) {
      if (!rp || typeof rp !== "object") continue;
      for (const rpk of ["allowWhen", "maskWhen", "visibleWhen", "maskExpr"]) {
        if (rp[rpk] !== undefined) rp[rpk] = compactExprSlot(rp[rpk], counter, maxLine);
      }
      if (Array.isArray(rp["rules"])) {
        for (const rItem of rp["rules"]) {
          if (rItem && typeof rItem === "object") {
            const rr = rItem as Record<string, unknown>;
            if (rr["when"] !== undefined) rr["when"] = compactExprSlot(rr["when"], counter, maxLine);
          }
        }
      }
    }
  }
  const rowPs = rules["rowPolicies"];
  if (rowPs && typeof rowPs === "object" && !Array.isArray(rowPs)) {
    for (const rowP of Object.values(rowPs as Record<string, Record<string, unknown>>)) {
      if (!rowP || typeof rowP !== "object") continue;
      if (Array.isArray(rowP["branches"])) {
        for (const br of rowP["branches"]) {
          if (br && typeof br === "object") {
            const bRec = br as Record<string, unknown>;
            if (bRec["whenPrincipal"] !== undefined) {
              bRec["whenPrincipal"] = compactExprSlot(bRec["whenPrincipal"], counter, maxLine);
            }
            if (bRec["valueExpr"] !== undefined) {
              bRec["valueExpr"] = compactExprSlot(bRec["valueExpr"], counter, maxLine);
            }
            if (Array.isArray(bRec["where"])) {
              for (const w of bRec["where"]) {
                if (w && typeof w === "object") {
                  const wRec = w as Record<string, unknown>;
                  if (wRec["value"] !== undefined) {
                    wRec["value"] = compactExprSlot(wRec["value"], counter, maxLine);
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  const dts = rules["decisionTables"];
  if (dts && typeof dts === "object" && !Array.isArray(dts)) {
    for (const dt of Object.values(dts as Record<string, Record<string, unknown>>)) {
      compactDecisionTableInPlace(dt, counter, maxLine);
    }
  }
}

function compactBackendModuleInPlace(
  doc: Record<string, unknown>,
  counter: { count: number },
  maxLine: number
): void {
  compactRulesBlockInPlace(doc["rules"] as Record<string, unknown> | undefined, counter, maxLine);
  const domain = (doc["domain"] as Record<string, unknown> | undefined) ?? {};
  const aggs = (domain["aggregates"] as Record<string, Record<string, unknown>> | undefined) ?? {};
  for (const agg of Object.values(aggs)) {
    if (!agg || typeof agg !== "object") continue;
    const lc = agg["loadContext"];
    if (lc && typeof lc === "object" && !Array.isArray(lc)) {
      for (const lcSpec of Object.values(lc as Record<string, Record<string, unknown>>)) {
        if (lcSpec && typeof lcSpec === "object") {
          for (const lk of ["idFrom", "effectiveAtFrom", "when"]) {
            if (lcSpec[lk] !== undefined) lcSpec[lk] = compactExprSlot(lcSpec[lk], counter, maxLine);
          }
        }
      }
    }
    compactStateMachineInPlace(agg["stateMachine"] as Record<string, unknown> | undefined, counter, maxLine);
  }
  const inbound = (doc["inbound"] as Record<string, unknown> | undefined) ?? {};
  for (const bindGroup of ["documentBindings", "eventBindings", "messageBindings"]) {
    const grp = inbound[bindGroup];
    if (grp && typeof grp === "object" && !Array.isArray(grp)) {
      for (const bSpec of Object.values(grp as Record<string, Record<string, unknown>>)) {
        if (!bSpec || typeof bSpec !== "object") continue;
        for (const ek of ["targetId", "filename", "when", "workbookPatch", "data"]) {
          if (bSpec[ek] !== undefined && typeof bSpec[ek] === "object") {
            if (isJsonLogicOperatorMap(bSpec[ek] as JsonObj)) {
              bSpec[ek] = compactExprSlot(bSpec[ek], counter, maxLine);
            }
          }
        }
      }
    }
  }
}

function compactSurfaceNodeInPlace(
  node: unknown,
  counter: { count: number },
  maxLine: number
): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const n = node as Record<string, unknown>;
  for (const ek of ["visibleWhen", "headingExpr", "subtitleExpr"]) {
    if (n[ek] !== undefined) n[ek] = compactExprSlot(n[ek], counter, maxLine);
  }
  if (Array.isArray(n["triggers"])) {
    for (const tr of n["triggers"]) {
      if (tr && typeof tr === "object") {
        const tRec = tr as Record<string, unknown>;
        if (tRec["visibleWhen"] !== undefined) {
          tRec["visibleWhen"] = compactExprSlot(tRec["visibleWhen"], counter, maxLine);
        }
      }
    }
  }
  if (Array.isArray(n["kpis"])) {
    for (const kpi of n["kpis"]) {
      if (kpi && typeof kpi === "object") {
        const kRec = kpi as Record<string, unknown>;
        for (const kk of ["valueExpr", "noteExpr", "toneExpr", "progressExpr", "barShareExpr", "segmentsExpr", "visibleWhen"]) {
          if (kRec[kk] !== undefined) kRec[kk] = compactExprSlot(kRec[kk], counter, maxLine);
        }
      }
    }
  }
  if (Array.isArray(n["tabs"])) {
    for (const tab of n["tabs"]) {
      if (tab && typeof tab === "object") {
        const tb = tab as Record<string, unknown>;
        for (const tk of ["visibleWhen", "dotWhen", "badgeExpr"]) {
          if (tb[tk] !== undefined) tb[tk] = compactExprSlot(tb[tk], counter, maxLine);
        }
        if (Array.isArray(tb["triggers"])) {
          for (const tr of tb["triggers"]) {
            if (tr && typeof tr === "object") {
              const tRec = tr as Record<string, unknown>;
              if (tRec["visibleWhen"] !== undefined) {
                tRec["visibleWhen"] = compactExprSlot(tRec["visibleWhen"], counter, maxLine);
              }
            }
          }
        }
        compactSurfaceNodeInPlace(tb["content"], counter, maxLine);
      }
    }
  }
  if (Array.isArray(n["items"])) {
    for (const it of n["items"]) compactSurfaceNodeInPlace(it, counter, maxLine);
  }
  if (Array.isArray(n["steps"])) {
    for (const st of n["steps"]) {
      if (st && typeof st === "object") {
        compactSurfaceNodeInPlace((st as Record<string, unknown>)["content"], counter, maxLine);
      }
    }
  }
  compactSurfaceNodeInPlace(n["content"], counter, maxLine);
  if (n["regions"] && typeof n["regions"] === "object" && !Array.isArray(n["regions"])) {
    for (const reg of Object.values(n["regions"] as Record<string, unknown>)) {
      compactSurfaceNodeInPlace(reg, counter, maxLine);
    }
  }
}

function compactFrontendModuleInPlace(
  doc: Record<string, unknown>,
  counter: { count: number },
  maxLine: number
): void {
  compactRulesBlockInPlace(doc["rules"] as Record<string, unknown> | undefined, counter, maxLine);
  compactStateMachineInPlace(doc["stateMachine"] as Record<string, unknown> | undefined, counter, maxLine);
  const shell = doc["shell"];
  if (shell && typeof shell === "object" && !Array.isArray(shell)) {
    const sRec = shell as Record<string, unknown>;
    if (Array.isArray(sRec["banners"])) {
      for (const b of sRec["banners"]) {
        if (b && typeof b === "object") {
          const bRec = b as Record<string, unknown>;
          for (const bk of ["visibleWhen", "metaExpr"]) {
            if (bRec[bk] !== undefined) bRec[bk] = compactExprSlot(bRec[bk], counter, maxLine);
          }
        }
      }
    }
    if (Array.isArray(sRec["nav"])) {
      for (const nv of sRec["nav"]) {
        if (nv && typeof nv === "object") {
          const nRec = nv as Record<string, unknown>;
          for (const nk of ["visibleWhen", "activeWhen", "badgeExpr"]) {
            if (nRec[nk] !== undefined) nRec[nk] = compactExprSlot(nRec[nk], counter, maxLine);
          }
        }
      }
    }
  }
  const surfaces = doc["surfaces"];
  if (surfaces && typeof surfaces === "object" && !Array.isArray(surfaces)) {
    const surfRec = surfaces as Record<string, unknown>;
    compactSurfaceNodeInPlace(surfRec["root"], counter, maxLine);
    const overlays = surfRec["overlays"];
    if (overlays && typeof overlays === "object" && !Array.isArray(overlays)) {
      for (const ov of Object.values(overlays as Record<string, unknown>)) {
        compactSurfaceNodeInPlace(ov, counter, maxLine);
      }
    }
  }
}

function compactVerificationStepsInPlace(
  steps: unknown,
  counter: { count: number },
  maxLine: number
): void {
  if (!Array.isArray(steps)) return;
  for (const rawStep of steps) {
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) continue;
    const st = rawStep as Record<string, unknown>;
    if (st["forEach"] && typeof st["forEach"] === "object" && !Array.isArray(st["forEach"])) {
      const fe = st["forEach"] as Record<string, unknown>;
      if (fe["when"] !== undefined) fe["when"] = compactExprSlot(fe["when"], counter, maxLine);
      compactVerificationStepsInPlace(fe["steps"], counter, maxLine);
      continue;
    }
    if (st["expectWhere"] !== undefined) {
      if (Array.isArray(st["expectWhere"])) {
        st["expectWhere"] = st["expectWhere"].map((entry) => {
          if (entry && typeof entry === "object" && !Array.isArray(entry) && Object.hasOwn(entry, "expr")) {
            const eRec = entry as Record<string, unknown>;
            return { ...eRec, expr: compactExprSlot(eRec["expr"], counter, maxLine) };
          }
          return compactExprSlot(entry, counter, maxLine);
        });
      } else {
        st["expectWhere"] = compactExprSlot(st["expectWhere"], counter, maxLine);
      }
    }
    if (st["expectOutbox"] && typeof st["expectOutbox"] === "object" && !Array.isArray(st["expectOutbox"])) {
      const ob = st["expectOutbox"] as Record<string, unknown>;
      if (ob["expectWhere"] !== undefined) {
        ob["expectWhere"] = compactExprSlot(ob["expectWhere"], counter, maxLine);
      }
    }
    if (st["capture"] && typeof st["capture"] === "object" && !Array.isArray(st["capture"])) {
      const cap = st["capture"] as Record<string, unknown>;
      for (const [ck, cv] of Object.entries(cap)) {
        if (cv && typeof cv === "object" && !Array.isArray(cv) && (cv as Record<string, unknown>)["expr"] !== undefined) {
          cap[ck] = { expr: compactExprSlot((cv as Record<string, unknown>)["expr"], counter, maxLine) };
        }
      }
    }
  }
}

function compactVerificationSuiteInPlace(
  doc: Record<string, unknown>,
  counter: { count: number },
  maxLine: number
): void {
  const scenarios = doc["scenarios"];
  if (!Array.isArray(scenarios)) return;
  for (const sc of scenarios) {
    if (sc && typeof sc === "object" && !Array.isArray(sc)) {
      compactVerificationStepsInPlace((sc as Record<string, unknown>)["steps"], counter, maxLine);
    }
  }
}
