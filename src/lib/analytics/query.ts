import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api/http";

/**
 * Query string of the analytics routes:
 *   ?from=YYYY-MM-DD&to=YYYY-MM-DD[&product_id=<id>][&role=full|hook|body|cta]
 * The leaderboard takes from/to (both or neither; default: the last 7
 * inclusive UTC days) and role, but no product filter. The creative library
 * takes from/to or a preset (default: 30d) and its own filters.
 * The period is inclusive and at most MAX_PERIOD_DAYS long; the RPCs check
 * the same rule (22023, HINT invalid_period).
 */

/** to − from may be at most 365 days, so a period spans up to 366 days. */
export const MAX_PERIOD_DAYS = 366;
const DAY_MS = 86_400_000;

export const EDITOR_ROLES = ["full", "hook", "body", "cta"] as const;
export type EditorRole = (typeof EDITOR_ROLES)[number];

/** Milliseconds since the epoch for a real calendar date, else null (2026-02-30 → null). */
function utcDay(value: string): number | null {
  const [year, month, day] = value.split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined) return null;
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? time : null;
}

const dateSchema = z.iso.date("Use a YYYY-MM-DD date.").refine((value) => utcDay(value) !== null, "Not a calendar date.");

const idSchema = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

function checkPeriod({ from, to }: { from: string; to: string }, ctx: z.RefinementCtx): void {
  const start = utcDay(from);
  const end = utcDay(to);
  if (start === null || end === null) return; // already reported by dateSchema
  if (start > end) ctx.addIssue({ code: "custom", path: ["from"], message: "from must be on or before to." });
  else if ((end - start) / DAY_MS + 1 > MAX_PERIOD_DAYS) {
    ctx.addIssue({ code: "custom", path: ["to"], message: `The period can be at most ${MAX_PERIOD_DAYS} days.` });
  }
}

const periodSchema = z.object({ from: dateSchema, to: dateSchema }).superRefine(checkPeriod);

const ownerQuerySchema = z
  .object({
    from: dateSchema,
    to: dateSchema,
    product_id: idSchema.optional(),
    role: z.enum(EDITOR_ROLES).optional(),
  })
  .superRefine(checkPeriod);

export type Period = { from: string; to: string };
export type OwnerQuery = Period & { productId: number | null; role: EditorRole | null };

type Parsed<T> = { kind: "ok"; query: T } | { kind: "error"; response: NextResponse };

/** One value per key; "" counts as absent for the optional filters. */
function readParams(params: URLSearchParams, keys: readonly string[]) {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = params.get(key);
    if (value !== null && value !== "") out[key] = value;
  }
  return out;
}

function invalid(error: z.ZodError): NextResponse {
  return apiError("invalid_request", "Invalid query.", {
    issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
  });
}

/** from/to plus the optional product and role filters (Owner/Admin routes). */
export function parseOwnerQuery(params: URLSearchParams): Parsed<OwnerQuery> {
  const parsed = ownerQuerySchema.safeParse(readParams(params, ["from", "to", "product_id", "role"]));
  if (!parsed.success) return { kind: "error", response: invalid(parsed.error) };
  const { from, to, product_id, role } = parsed.data;
  return { kind: "ok", query: { from, to, productId: product_id ?? null, role: role ?? null } };
}

/** from/to only (the editor's own view has no product or role filter). */
export function parsePeriodQuery(params: URLSearchParams): Parsed<Period> {
  const parsed = periodSchema.safeParse(readParams(params, ["from", "to"]));
  if (!parsed.success) return { kind: "error", response: invalid(parsed.error) };
  return { kind: "ok", query: parsed.data };
}

const leaderboardQuerySchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    role: z.enum(EDITOR_ROLES).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.from === undefined && value.to === undefined) return;
    if (value.from === undefined || value.to === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [value.from === undefined ? "from" : "to"],
        message: "Send both from and to, or neither.",
      });
      return;
    }
    checkPeriod({ from: value.from, to: value.to }, ctx);
  });

export type LeaderboardQuery = Period & { role: EditorRole | null };

/** YYYY-MM-DD of a UTC day. */
function isoDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/** The last `days` inclusive UTC days ending today. */
function lastDays(days: number, now: Date): Period {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { from: isoDay(today - (days - 1) * DAY_MS), to: isoDay(today) };
}

/** The last 7 inclusive UTC days ending today. */
export function defaultLeaderboardPeriod(now: Date): Period {
  return lastDays(7, now);
}

/** What the leaderboard page asks for on a first visit: its API query string is empty. */
export function defaultLeaderboardQuery(now: Date): LeaderboardQuery {
  return { ...defaultLeaderboardPeriod(now), role: null };
}

/** What the financial view asks for on a first visit: the last 30 inclusive UTC days, no filter. */
export function defaultOwnerQuery(now: Date): OwnerQuery {
  return { ...lastDays(30, now), productId: null, role: null };
}

/** from/to (optional together) plus the optional role filter (any member). */
export function parseLeaderboardQuery(params: URLSearchParams, now: Date): Parsed<LeaderboardQuery> {
  const parsed = leaderboardQuerySchema.safeParse(readParams(params, ["from", "to", "role"]));
  if (!parsed.success) return { kind: "error", response: invalid(parsed.error) };
  const { from, to, role } = parsed.data;
  const period = from !== undefined && to !== undefined ? { from, to } : defaultLeaderboardPeriod(now);
  return { kind: "ok", query: { ...period, role: role ?? null } };
}

const LIBRARY_PRESET_DAYS = { "7d": 7, "14d": 14, "30d": 30, "90d": 90 } as const;
const MAX_TAG_FILTERS = 100;

const libraryQuerySchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    preset: z.enum(["7d", "14d", "30d", "90d"]).optional(),
    search: z
      .string()
      .max(200, "Search for at most 200 characters.")
      .refine((value) => !value.includes("\u0000"), "must not contain NUL characters")
      .optional(),
    tags: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.coerce.number<string>().int().positive().max(Number.MAX_SAFE_INTEGER)).max(MAX_TAG_FILTERS))
      .optional(),
    editor_id: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(500),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  })
  .superRefine(({ from, to, preset }, ctx) => {
    if (preset !== undefined && (from !== undefined || to !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["preset"], message: "Send either preset or from and to." });
      return;
    }
    if (from === undefined && to === undefined) return;
    if (from === undefined || to === undefined) {
      ctx.addIssue({ code: "custom", path: [from === undefined ? "from" : "to"], message: "Send both from and to, or neither." });
      return;
    }
    checkPeriod({ from, to }, ctx);
  });

export type LibraryQuery = Period & {
  search: string | null;
  tagOptionIds: number[] | null;
  editorId: number | null;
  limit: number;
  offset: number;
};

/** The creative library's period, filters and page (any member). `tags` is a comma-separated list of tag option ids. */
export function parseLibraryQuery(params: URLSearchParams, now: Date): Parsed<LibraryQuery> {
  const keys = ["from", "to", "preset", "search", "tags", "editor_id", "limit", "offset"];
  const parsed = libraryQuerySchema.safeParse(readParams(params, keys));
  if (!parsed.success) return { kind: "error", response: invalid(parsed.error) };
  const { from, to, preset, search, tags, editor_id, limit, offset } = parsed.data;
  const period = from !== undefined && to !== undefined ? { from, to } : lastDays(LIBRARY_PRESET_DAYS[preset ?? "30d"], now);
  return {
    kind: "ok",
    query: { ...period, search: search ?? null, tagOptionIds: tags ?? null, editorId: editor_id ?? null, limit, offset },
  };
}

/** The Creative Library page's page size (its DEFAULT_PAGE_LIMIT); the API's own default is 500. */
const LIBRARY_PAGE_LIMIT = 50;

/** What the Creative Library page asks for on a first visit: `preset=30d&limit=50`. */
export function defaultLibraryQuery(now: Date): LibraryQuery {
  return { ...lastDays(30, now), search: null, tagOptionIds: null, editorId: null, limit: LIBRARY_PAGE_LIMIT, offset: 0 };
}
