// Turns a value into the text that Word and PDF show, and into the number format that Excel applies.
import type { Cell, Format, Theme, Value } from "./model.ts";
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
  return { value: v as Value, format: format ?? (typeof v === "number" ? (Number.isInteger(v) ? "int" : "number") : "text") };
}
export function show({ value: v, format }: Cell, theme: Theme): string {
  if (v === undefined) return "";
  if (typeof v === "boolean") return v ? "✓" : "–";
  if (v instanceof Date) return v.toLocaleDateString(theme.locale, { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" });
  if (typeof v === "string" || format === "text") return String(v);
  const digits = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  if (format === "money") return `${theme.currency} ${v.toLocaleString(theme.locale, digits)}`;
  if (format === "percent") return v.toLocaleString(theme.locale, { style: "percent", maximumFractionDigits: 1 });
  return v.toLocaleString(theme.locale, format === "int" ? { maximumFractionDigits: 0 } : digits);
}
export const isNumeric = (c: Cell) => typeof c.value === "number" && c.format !== "text";
