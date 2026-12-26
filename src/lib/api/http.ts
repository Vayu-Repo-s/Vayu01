import "server-only";
import { NextResponse } from "next/server";
import { z } from "zod";
import { checkRequestOrigin, CROSS_ORIGIN_ERROR } from "@/lib/api/origin";
import { connectionMode } from "@/lib/meta/connection-mode";
import { redactLogText } from "@/lib/meta/log";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createClient } from "@/lib/supabase/server";

export type ApiErrorCode =
  | "unauthorized"
  | "billing_required"
  | "forbidden"
  | "not_found"
  | "invalid_request"
  | "unprocessable"
  | "cooldown"
  | "throttled"
  | "conflict"
  | "payload_too_large"
  | "unsupported_media_type"
  | "upstream_error"
  | "unavailable"
  | "server_error";

const STATUS: Record<ApiErrorCode, number> = {
  unauthorized: 401,
  billing_required: 402,
  forbidden: 403,
  not_found: 404,
  invalid_request: 400,
  unprocessable: 422,
  cooldown: 429,
  throttled: 429,
  conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  upstream_error: 502,
  unavailable: 503,
  server_error: 500,
};

/** Error body: { error: { code, message, ...details } }. Never include secrets. */
export function apiError(
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
  headers?: HeadersInit,
): NextResponse {
  return NextResponse.json({ error: { code, message, ...details } }, { status: STATUS[code], headers });
}

export type UserClient = Awaited<ReturnType<typeof createClient>>;

export type AuthResult = { kind: "ok"; supabase: UserClient; userId: string } | { kind: "error"; response: NextResponse };

/** The signed-in user (JWT verified by getClaims) and their RLS-bound client. */
export async function requireUser(): Promise<AuthResult> {
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getClaims();
  const userId = data?.claims.sub;
  if (error || typeof userId !== "string" || userId === "") {
    return { kind: "error", response: apiError("unauthorized", "Sign in first.") };
  }
  return { kind: "ok", supabase, userId };
}

export type BodyResult<T> = { kind: "ok"; data: T } | { kind: "error"; response: NextResponse };

/**
 * 403 for a write sent from another origin, else null. The proxy checks every
 * path already; routes check again so none depends on the matcher. The body
 * readers below call it, so only a route without one calls it directly.
 */
export function crossOriginError(request: Request): NextResponse | null {
  return checkRequestOrigin(request).kind === "refused" ? NextResponse.json(CROSS_ORIGIN_ERROR, { status: 403 }) : null;
}

/**
 * 415 unless the body is declared as JSON. A plain HTML form can only send
 * urlencoded, multipart or text/plain, so this also forces a CORS preflight.
 */
function notJsonError(request: Request): NextResponse | null {
  const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (mediaType === "application/json") return null;
  return apiError("unsupported_media_type", "Send the body as application/json.");
}

/** Parse a JSON body with a Zod schema. */
export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<BodyResult<T>> {
  const refused = crossOriginError(request) ?? notJsonError(request);
  if (refused !== null) return { kind: "error", response: refused };
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { kind: "error", response: apiError("invalid_request", "Body must be JSON.") };
  }
  return parseBody(body, schema);
}

export type LimitedBody = { kind: "ok"; bytes: Uint8Array<ArrayBuffer> } | { kind: "too_large" } | { kind: "unreadable" };

/**
 * Read a raw request body, counting the bytes that actually arrive (never
 * trusting Content-Length, which may be missing or wrong with chunked
 * uploads). As soon as the total passes maxBytes the stream is cancelled and
 * nothing more is buffered.
 */
export async function readBodyWithLimit(request: Request, maxBytes: number): Promise<LimitedBody> {
  if (request.body === null) return { kind: "ok", bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { kind: "unreadable" };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", bytes };
}

/** Like readJson, but an empty body counts as `{}` (for action endpoints that usually take none). */
export async function readOptionalJson<T>(request: Request, schema: z.ZodType<T>): Promise<BodyResult<T>> {
  const refused = crossOriginError(request);
  if (refused !== null) return { kind: "error", response: refused };
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { kind: "error", response: apiError("invalid_request", "Body must be JSON.") };
  }
  if (text.trim() === "") return parseBody({}, schema);
  const notJson = notJsonError(request);
  if (notJson !== null) return { kind: "error", response: notJson };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "error", response: apiError("invalid_request", "Body must be JSON.") };
  }
  return parseBody(body, schema);
}

function parseBody<T>(body: unknown, schema: z.ZodType<T>): BodyResult<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return {
      kind: "error",
      response: apiError("invalid_request", "Invalid request body.", {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      }),
    };
  }
  return { kind: "ok", data: parsed.data };
}

/**
 * The connection, if the user may manage it. RLS on meta_connections only
 * shows rows of workspaces where the user is owner/admin, so "not visible"
 * covers both "doesn't exist" and "not allowed" without leaking which.
 * A user may manage several workspaces: when the request names the one it is
 * for, a connection of any other workspace is "not found" too.
 * The Vault secret id is never read; `mode` says whether Meta can be called.
 */
export async function findManageableConnection(supabase: UserClient, connectionId: number, workspaceId?: number) {
  const query = supabase
    .from("meta_connections")
    .select("id, workspace_id, ad_account_id, currency, timezone_name, status, provider")
    .eq("id", connectionId);
  const { data, error } = await (workspaceId === undefined ? query : query.eq("workspace_id", workspaceId)).maybeSingle();
  if (error) return { kind: "error" as const, response: apiError("server_error", "Could not load the connection.") };
  if (data === null) return { kind: "error" as const, response: apiError("not_found", "Connection not found.") };
  return { kind: "ok" as const, connection: { ...data, mode: connectionMode(data.provider) } };
}

export type WorkspaceRole = "owner" | "admin" | "editor";

/**
 * The caller's role in a workspace, or an error response.
 * No membership row → 404 (never reveal that another workspace exists).
 */
export async function requireMember({
  supabase,
  userId,
  workspaceId,
}: {
  supabase: UserClient;
  userId: string;
  workspaceId: number;
}): Promise<{ kind: "ok"; role: WorkspaceRole } | { kind: "error"; response: NextResponse }> {
  const { data, error } = await supabase
    .from("workspace_members")
    .select("role")
    .eq("workspace_id", workspaceId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return { kind: "error", response: apiError("server_error", "Could not check your workspace role.") };
  if (data === null) return { kind: "error", response: apiError("not_found", "Workspace not found.") };
  return { kind: "ok", role: data.role };
}

/** Like requireMember, and an editor → 403 for Owner/Admin-only routes. */
export async function requireManager(args: {
  supabase: UserClient;
  userId: string;
  workspaceId: number;
}): Promise<{ kind: "ok"; role: "owner" | "admin" } | { kind: "error"; response: NextResponse }> {
  const member = await requireMember(args);
  if (member.kind === "error") return member;
  if (member.role === "editor") {
    return { kind: "error", response: apiError("forbidden", "Only owners and admins can do this.") };
  }
  return { kind: "ok", role: member.role };
}

const idSchema = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** A positive integer id from a path segment or query value, else null. */
export function parseId(value: unknown): number | null {
  const parsed = idSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type ManagerContext = { supabase: UserClient; userId: string; workspaceId: number; role: "owner" | "admin" };

/** Signed in + valid workspace id + Owner/Admin of it. */
export async function requireWorkspaceManager(
  rawWorkspaceId: string,
): Promise<{ kind: "ok"; ctx: ManagerContext } | { kind: "error"; response: NextResponse }> {
  const auth = await requireUser();
  if (auth.kind === "error") return auth;
  const workspaceId = parseId(rawWorkspaceId);
  if (workspaceId === null) return { kind: "error", response: apiError("not_found", "Workspace not found.") };
  const manager = await requireManager({ supabase: auth.supabase, userId: auth.userId, workspaceId });
  if (manager.kind === "error") return manager;
  return { kind: "ok", ctx: { supabase: auth.supabase, userId: auth.userId, workspaceId, role: manager.role } };
}

export type MemberContext = { supabase: UserClient; userId: string; workspaceId: number; role: WorkspaceRole };

/** Signed in + valid workspace id + any role in it (RLS then decides what they see). */
export async function requireWorkspaceMember(
  rawWorkspaceId: string,
): Promise<{ kind: "ok"; ctx: MemberContext } | { kind: "error"; response: NextResponse }> {
  const auth = await requireUser();
  if (auth.kind === "error") return auth;
  const workspaceId = parseId(rawWorkspaceId);
  if (workspaceId === null) return { kind: "error", response: apiError("not_found", "Workspace not found.") };
  const member = await requireMember({ supabase: auth.supabase, userId: auth.userId, workspaceId });
  if (member.kind === "error") return member;
  return { kind: "ok", ctx: { supabase: auth.supabase, userId: auth.userId, workspaceId, role: member.role } };
}

/**
 * Database guard triggers raise check_violation (23514) with one of these
 * HINTs (see the migrations); each maps to its own 422 message. A Map, so
 * no hint can resolve an Object.prototype key.
 */
const DATABASE_RULES: ReadonlyMap<string, string> = new Map([
  ["active_billing_payer", "Cancel the active subscription before removing the paying owner."],
  ["confirm_name_mismatch", "The name doesn't match this workspace."],
  ["editor_archived", "This editor is archived. Reactivate them first."],
  ["invalid_cell_value", "That value doesn't fit this column."],
  ["last_owner_required", "A workspace needs at least one owner."],
  ["member_not_admin", "Make this person an admin first."],
  ["product_archived", "This product is archived. Reactivate it first."],
  [
    "product_effective_roas_order",
    "target_roas must be at least breakeven_roas, counting the workspace default for any side the product doesn't set.",
  ],
  ["unit_not_attributed", "That creative isn't attributed to this editor."],
  [
    "workspace_settings_inverts_product_roas",
    "These ROAS targets would put a product's target below its breakeven. Adjust that product's overrides first.",
  ],
]);

/** 422 for a database guard rule, by its HINT; null for an unknown hint. */
export function databaseRuleError(hint: string | undefined, detail?: string): NextResponse | null {
  const message = hint === undefined ? undefined : DATABASE_RULES.get(hint);
  if (hint === undefined || message === undefined) return null;
  return apiError("unprocessable", message, { reason: hint, ...(detail ? { detail } : {}) });
}

class UnexpectedDatabaseError extends Error {
  constructor() {
    super("The database refused a request for an unmapped reason.");
    this.name = "UnexpectedDatabaseError";
  }
}

/**
 * 422 for a check no HINT names. Postgres' text (table and constraint names)
 * goes to the server log only; `details` holds the row's values, so not even there.
 */
function unknownRuleError(error: { message: string; hint?: string }): NextResponse {
  console.warn("[api] unmapped check violation", { message: redactLogText(error.message), hint: error.hint ?? null });
  return apiError("unprocessable", "The values break a database rule.", { reason: "check_violation" });
}

/** Map a Postgres error from a user write to a clean API error. */
export function writeErrorResponse({
  error,
  conflictMessage,
  fallbackMessage,
}: {
  error: { code?: string; message: string; hint?: string; details?: string };
  conflictMessage: string;
  fallbackMessage: string;
}): NextResponse {
  switch (error.code) {
    case "23505": // unique_violation
      return apiError("conflict", conflictMessage);
    case "23503": // foreign_key_violation: target not in this workspace
      return apiError("unprocessable", "A referenced record does not exist in this workspace.");
    case "23514": // check_violation (incl. trigger guards)
      return databaseRuleError(error.hint, error.details) ?? unknownRuleError(error);
    case "42501": // insufficient_privilege / RLS
      return apiError("forbidden", "You can't change this.");
    default:
      // Made here, so the report's stack leads to the route that failed.
      reportServerError(new UnexpectedDatabaseError(), { code: "server_database_error" });
      return apiError("server_error", fallbackMessage);
  }
}

const PAGE_SIZE = 1000; // PostgREST's default max rows per request
const MAX_PAGES = 100;
export const SELECT_ALL_MAX_ROWS = PAGE_SIZE * MAX_PAGES;

/**
 * Read every row of a query in pages of 1000 (PostgREST caps a response),
 * up to SELECT_ALL_MAX_ROWS. Exactly the cap succeeds; one row more is an
 * error, never a silent truncation.
 * `page(from, to)` must apply a stable order and `.range(from, to)`.
 */
export async function selectAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<{ kind: "ok"; rows: T[] } | { kind: "error"; message: string }> {
  const rows: T[] = [];
  for (let index = 0; index < MAX_PAGES; index += 1) {
    const from = index * PAGE_SIZE;
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) return { kind: "error", message: error.message };
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return { kind: "ok", rows };
  }
  // Every page was full: probe one row past the cap to tell "exactly the cap" from "more".
  const { data, error } = await page(SELECT_ALL_MAX_ROWS, SELECT_ALL_MAX_ROWS);
  if (error) return { kind: "error", message: error.message };
  if ((data ?? []).length > 0) {
    return { kind: "error", message: `More than ${SELECT_ALL_MAX_ROWS} rows; narrow the request.` };
  }
  return { kind: "ok", rows };
}

/** 422 with field issues from a cross-field rule (the body parsed, but the values don't fit together). */
export function validationError(issues: readonly { path: string; message: string }[]): NextResponse {
  return apiError("unprocessable", "Some values are not allowed together.", { issues });
}

/** `?flag=true|1` → true; anything else → false. */
export function queryFlag(value: string | null): boolean {
  return value === "true" || value === "1";
}
