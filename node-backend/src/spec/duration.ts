/**
 * ISO-8601 duration parsing and formatting (e.g. PT1.2S, PT24H, PT48H, P2D).
 */

const ISO_DURATION_PATTERN =
  /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function parseIsoDurationMs(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "P" || trimmed === "PT") {
    throw new Error(`invalid ISO-8601 duration "${raw}"`);
  }
  const match = ISO_DURATION_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(`invalid ISO-8601 duration "${raw}"`);
  }
  const years = match[1] ? Number.parseInt(match[1], 10) : 0;
  const months = match[2] ? Number.parseInt(match[2], 10) : 0;
  const weeks = match[3] ? Number.parseInt(match[3], 10) : 0;
  const days = match[4] ? Number.parseInt(match[4], 10) : 0;
  const hours = match[5] ? Number.parseInt(match[5], 10) : 0;
  const minutes = match[6] ? Number.parseInt(match[6], 10) : 0;
  const seconds = match[7] ? Number.parseFloat(match[7]) : 0;

  return Math.round(
    years * 365 * DAY_MS +
      months * 30 * DAY_MS +
      weeks * 7 * DAY_MS +
      days * DAY_MS +
      hours * HOUR_MS +
      minutes * MINUTE_MS +
      seconds * SECOND_MS,
  );
}

export function formatIsoDuration(durationMs: number): string {
  if (durationMs === 0) {
    return "PT0S";
  }
  const negative = durationMs < 0;
  let remaining = Math.abs(Math.trunc(durationMs));
  const hours = Math.floor(remaining / HOUR_MS);
  remaining -= hours * HOUR_MS;
  const minutes = Math.floor(remaining / MINUTE_MS);
  remaining -= minutes * MINUTE_MS;
  const seconds = Math.floor(remaining / SECOND_MS);
  const millis = remaining % SECOND_MS;

  let out = negative ? "PT-" : "PT";
  if (hours > 0) {
    out += `${hours}H`;
  }
  if (minutes > 0) {
    out += `${minutes}M`;
  }
  if (seconds > 0 || millis > 0) {
    if (millis === 0) {
      out += `${seconds}S`;
    } else {
      const frac = String(millis).padStart(3, "0").replace(/0+$/, "");
      out += `${seconds}.${frac}S`;
    }
  }
  return out;
}
