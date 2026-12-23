// Turns a value into the text that Word and PDF show, and into the number format that Excel applies.
import type { Cell, Format, Theme, Value } from "./model.ts";
/** The decimals of an amount of money. A cell of money holds its rounded value, so a total adds what the lines show. */
export const MONEY_DIGITS = 2;
/**
 * Rounds half away from zero on the number's shortest decimal form, as the shown text and Excel's ROUND do:
 * 1.005 becomes 1.01, although its binary value lies just below.
 */
export function rounded(v: number, digits: number): number {
  const shortest = String(Math.abs(v));
  if (!Number.isFinite(v) || shortest.includes("e")) return Number(v.toFixed(digits));
  return Math.sign(v) * Number(`${Math.round(Number(`${shortest}e${digits}`))}e-${digits}`);
}
export function infer(v: unknown, format?: Format): Cell {
  if (typeof v === "string" && (format === "date" || (!format && /^\d{4}-\d\d-\d\d$/.test(v)))) {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new Error(`"${v}" is not a date`);
    return { value: d, format: "date" };
  }
  if (v instanceof Date) return { value: v, format: "date" };
  if (v !== undefined && typeof v === "object") throw new Error("an object or a list cannot be shown as a value");
  if (format && ["number", "int", "money", "percent"].includes(format) && v !== undefined && typeof v !== "number")
    throw new Error(`format "${format}" needs a number, not "${String(v)}"`);
  if (format === "money" && typeof v === "number") return { value: rounded(v, MONEY_DIGITS), format };
  return { value: v as Value, format: format ?? (typeof v === "number" ? (Number.isInteger(v) ? "int" : "number") : "text") };
}
export function show({ value: v, format }: Cell, theme: Theme): string {
  if (v === undefined) return "";
  if (typeof v === "boolean") return v ? "✓" : "–";
  if (v instanceof Date) return v.toLocaleDateString(theme.locale, { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" });
  if (typeof v === "string" || format === "text") return String(v);
  const digits = { minimumFractionDigits: MONEY_DIGITS, maximumFractionDigits: MONEY_DIGITS };
  // The signs that the theme names replace those of the locale, so the text does not follow the runtime's locale data.
  const written = (options: Intl.NumberFormatOptions) => new Intl.NumberFormat(theme.locale, options).formatToParts(v)
    .map((part) => (part.type === "group" ? (theme.group ?? part.value) : part.type === "decimal" ? (theme.decimal ?? part.value) : part.value)).join("");
  if (format === "money") return `${theme.currency} ${written(digits)}`;
  if (format === "percent") return written({ style: "percent", maximumFractionDigits: 1 });
  return written(format === "int" ? { maximumFractionDigits: 0 } : digits);
}
export const isNumeric = (c: Cell) => typeof c.value === "number" && c.format !== "text";
