import { z } from "zod";

/**
 * A JSON number that fits a Postgres `numeric(precision, scale)` column
 * exactly: at most `scale` decimals and fewer than `precision - scale`
 * integer digits. Rejecting extra decimals (instead of letting Postgres
 * round them) keeps sums like "weights add up to 1" exact.
 */
export function pgNumeric({ precision, scale }: { precision: number; scale: number }) {
  const limit = 10 ** (precision - scale);
  return z
    .number()
    .refine((v) => Number.isFinite(v), "must be a finite number")
    .refine((v) => Math.abs(v) < limit, `must be below ${limit}`)
    .refine((v) => hasAtMostDecimals(v, scale), `use at most ${scale} decimal places`);
}

export function hasAtMostDecimals(value: number, scale: number): boolean {
  const scaled = value * 10 ** scale;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
}

/** Integer thousandths, so sums of numeric(4,3) values compare exactly. */
export function thousandths(value: number): number {
  return Math.round(value * 1000);
}

export type FieldIssue = { path: string; message: string };
