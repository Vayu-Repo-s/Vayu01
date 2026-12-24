/**
 * Number helpers for Meta values. Meta sends numbers as strings; CSV exports
 * may add thousands separators. Money stays a decimal string end to end so no
 * float rounding happens before Postgres numeric.
 */

const DECIMAL_RE = /^\d+(\.\d+)?$/;

export type NumberParse = { kind: "ok"; value: string } | { kind: "empty" } | { kind: "invalid"; raw: string };

/** Normalise "1,234.50" / " 12 " / 3 -> "1234.50" / "12" / "3". Negative values are invalid. */
export function parseDecimal(raw: unknown): NumberParse {
  if (raw === null || raw === undefined) return { kind: "empty" };
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? { kind: "ok", value: String(raw) } : { kind: "invalid", raw: String(raw) };
  }
  if (typeof raw !== "string") return { kind: "invalid", raw: String(raw) };
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "-" || trimmed === "—") return { kind: "empty" };
  const cleaned = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed) ? trimmed.replaceAll(",", "") : trimmed;
  return DECIMAL_RE.test(cleaned) ? { kind: "ok", value: cleaned } : { kind: "invalid", raw: trimmed };
}

/** Counts are integers; Meta occasionally reports fractional (modelled) values, which are rounded. */
export function decimalToCount(value: string): number {
  return Math.round(Number(value));
}

/** avg seconds x plays, kept to 3 decimals for numeric(18,3). */
export function watchTimeTotal(avgSeconds: string, plays: number): string {
  return (Number(avgSeconds) * plays).toFixed(3);
}
