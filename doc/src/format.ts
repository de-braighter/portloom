// Turns a value into the text that Word and PDF show, and into the number format that Excel applies.
import type { Cell, Format, Theme, Value } from "./model.ts";
/** The decimals of an amount of money. A cell of money holds its rounded value, so a total adds what the lines show. */
export const MONEY_DIGITS = 2;
/**
 * Rounds half away from zero on the number's shortest decimal form, as the shown text and Excel's ROUND do:
 * 1.005 becomes 1.01, although its binary value lies just below.
 */
export function rounded(v: number, digits: number): number {
  if (!Number.isFinite(v)) return v;
  const shortest = String(Math.abs(v));
  // A number that prints with an exponent is below any decimal that is kept, or too large to hold one.
  if (shortest.includes("e")) return Math.abs(v) < 1 ? 0 : v;
  const [whole = "0", fraction = ""] = shortest.split(".");
  if (fraction.length <= digits) return v === 0 ? 0 : v;
  // The digits are rounded as a whole number, so no binary fraction decides a half.
  const kept = (BigInt(whole + fraction.slice(0, digits)) + (fraction[digits]! >= "5" ? 1n : 0n)).toString().padStart(digits + 1, "0"); // longer than digits, checked above
  const answer = Math.sign(v) * Number(`${kept.slice(0, kept.length - digits)}.${kept.slice(kept.length - digits)}`);
  return answer === 0 ? 0 : answer; // never -0, which would show as -0.00
}
const DAY = /^(\d{4})-(\d\d)-(\d\d)(?:T.*)?$/;
/** The day as the text writes it. A time after it is left out, so no time zone moves the day; a day that no calendar holds is refused. */
function dayOf(text: string): Date {
  const [, year, month, day] = DAY.exec(text) ?? [];
  const d = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (year === undefined || d.toISOString().slice(0, 10) !== `${year}-${month}-${day}`) throw new Error(`"${text}" is not a date`);
  return d;
}
export function infer(v: unknown, format?: Format): Cell {
  if (typeof v === "string" && (format === "date" || (!format && /^\d{4}-\d\d-\d\d$/.test(v)))) {
    return { value: dayOf(v), format: "date" };
  }
  if (v instanceof Date) return { value: v, format: "date" };
  if (format === "date" && v !== undefined) throw new Error(`format "date" needs a day as YYYY-MM-DD, not ${JSON.stringify(v)}`);
  if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`${String(v)} is not a number that can be shown`);
  if (v !== undefined && typeof v === "object") throw new Error("an object or a list cannot be shown as a value");
  if (format && ["number", "int", "money", "percent"].includes(format) && v !== undefined && typeof v !== "number")
    throw new Error(`format "${format}" needs a number, not "${String(v)}"`);
  if (Object.is(v, -0)) return infer(0, format); // a zero has no sign to show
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
