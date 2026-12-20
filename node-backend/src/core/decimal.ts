/**
 * Exact BigInt-backed decimal parsing, comparison, and fixed-scale formatting.
 */

export interface ExactDecimal {
  negative: boolean;
  digits: bigint;
  scale: number;
}

const DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

export function parseDecimal(raw: string): ExactDecimal {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error("empty decimal string");
  }
  const match = DECIMAL_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(`invalid decimal "${raw}"`);
  }
  const sign = match[1] ?? "";
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? "";
  const exponent = match[4] ? Number.parseInt(match[4], 10) : 0;

  let digits = BigInt(intPart + fracPart);
  let scale = fracPart.length - exponent;
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  const negative = sign === "-" && digits !== 0n;
  return { negative, digits, scale };
}

export function compareDecimals(leftRaw: string, rightRaw: string): -1 | 0 | 1 {
  const left = parseDecimal(leftRaw);
  const right = parseDecimal(rightRaw);
  const maxScale = Math.max(left.scale, right.scale);
  const leftScaled =
    (left.negative ? -left.digits : left.digits) * 10n ** BigInt(maxScale - left.scale);
  const rightScaled =
    (right.negative ? -right.digits : right.digits) * 10n ** BigInt(maxScale - right.scale);
  if (leftScaled < rightScaled) {
    return -1;
  }
  if (leftScaled > rightScaled) {
    return 1;
  }
  return 0;
}

export function formatDecimal(value: unknown, targetScale: number): string {
  if (value === null || value === undefined) {
    return "";
  }
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "bigint"
        ? String(value)
        : value instanceof Uint8Array
          ? new TextDecoder().decode(value)
          : String(value);
  const parsed = parseDecimal(raw);
  let scaled = parsed.digits;
  if (parsed.scale < targetScale) {
    scaled *= 10n ** BigInt(targetScale - parsed.scale);
  } else if (parsed.scale > targetScale) {
    const divisor = 10n ** BigInt(parsed.scale - targetScale);
    const half = divisor / 2n;
    scaled = (scaled + half) / divisor;
  }
  const prefix = parsed.negative && scaled !== 0n ? "-" : "";
  if (targetScale === 0) {
    return `${prefix}${scaled.toString()}`;
  }
  const text = scaled.toString().padStart(targetScale + 1, "0");
  const splitAt = text.length - targetScale;
  return `${prefix}${text.slice(0, splitAt)}.${text.slice(splitAt)}`;
}
