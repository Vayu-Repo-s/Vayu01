import { NextResponse, type NextRequest } from "next/server";
import { requireManager, requireUser } from "@/lib/api/http";
import { requireActiveBilling } from "@/lib/billing/guard";
import { warnSync } from "@/lib/meta/log";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { readZernioBinding, saveZernioLogin } from "@/lib/zernio/binding";
import { createZernioClient, ZernioError, type ZernioLogin } from "@/lib/zernio/client";
import { getZernioApiKey } from "@/lib/zernio/env";
import { clearStateCookie, readLoginState, STATE_PARAM, ZERNIO_STATE_COOKIE } from "@/lib/zernio/login-state";
import { INTEGRATIONS_PATH, zernioErrorPath, zernioPickPath, type ZernioConnectError } from "@/lib/zernio/return-path";

/**
 * GET /api/meta/zernio/callback: the return from the Facebook login.
 *
 * Nothing in the URL is trusted. The state cookie ties the return to the
 * browser, person and workspace that started; role and billing are checked
 * again; and the login comes from Zernio's list for this workspace's own
 * profile: an id in the URL can only choose among those. Zernio also sends a `connect_token`: it is a credential we don't
 * need, so it is never read, logged or passed on.
 *
 * Always a 303 to the Integrations tab (`zernio=pick&workspace=` or
 * `zernio_error=<code>`, see return-path.ts), or to sign-in.
 */
export async function GET(request: NextRequest) {
  const location = await finishLogin(request);
  // Relative, so the browser stays on the origin that holds its cookies.
  const response = new NextResponse(null, {
    status: 303,
    headers: { Location: location, "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
  });
  clearStateCookie(response);
  return response;
}

async function finishLogin(request: NextRequest): Promise<string> {
  const params = request.nextUrl.searchParams;
  const started = readLoginState({ cookie: request.cookies.get(ZERNIO_STATE_COOKIE)?.value, returned: params.get(STATE_PARAM) });
  if (started === null) return zernioErrorPath("state_invalid");
  const { workspaceId } = started;

  const auth = await requireUser();
  if (auth.kind === "error") return `/login?next=${encodeURIComponent(INTEGRATIONS_PATH)}`;
  if (auth.userId !== started.userId) return zernioErrorPath("state_invalid");
  const { supabase, userId } = auth;
  const manager = await requireManager({ supabase, userId, workspaceId });
  if (manager.kind === "error") return zernioErrorPath("forbidden");
  const paused = await requireActiveBilling({ supabase, workspaceId });
  if (paused !== null) return paused.status === 402 ? zernioErrorPath("billing_required") : connectFailed("billing_check_failed");
  const apiKey = getZernioApiKey();
  if (apiKey === null) return zernioErrorPath("unavailable");

  const refused = params.get("error");
  if (refused !== null) {
    const details = ["error_reason", "platform_error", "platform_error_reason"].flatMap((name) => params.get(name) ?? []);
    const word = refusal({ error: refused, details });
    return word === "connect_failed" ? connectFailed(refusalLogWord({ error: refused, details })) : zernioErrorPath(word);
  }

  const db = createAdminClient();
  try {
    const binding = await readZernioBinding({ db, workspaceId });
    const profileId = binding?.profileId ?? null;
    if (profileId === null || profileId !== started.zernioProfileId) return zernioErrorPath("state_invalid");

    const logins = await createZernioClient({ apiKey }).listLogins(profileId);
    const login = ownLogin({ logins, named: ["adsAccountId", "accountId"].flatMap((name) => params.get(name) ?? []) });
    if (login === undefined) return connectFailed(logins.length === 0 ? "no_working_login" : "login_not_matched");
    await saveZernioLogin({ db, workspaceId, profileId, accountId: login.id });
    return zernioPickPath(workspaceId);
  } catch (error) {
    if (error instanceof ZernioError) return error.reason === "account_problem" ? zernioErrorPath("unavailable") : connectFailed("login_list_failed");
    reportServerError(error, { code: "zernio_connect_failed", route: "/api/meta/zernio/callback", routeType: "route" });
    return connectFailed("unexpected_error");
  }
}

/**
 * The login that just finished. A profile normally has one. With several, the
 * URL's ids choose: `accountId` may name the login or the `facebook` account
 * above it. No clear match means none.
 */
function ownLogin({ logins, named }: { logins: readonly ZernioLogin[]; named: readonly string[] }): ZernioLogin | undefined {
  if (logins.length === 1) return logins[0];
  for (const id of named) {
    const matches = logins.filter((login) => login.id === id || login.parentAccountId === id);
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

/** What Zernio can answer that has no message of its own. Only these words are logged, never the URL's text. */
const LOGGED_REFUSALS = ["no_pages_granted", "page_not_granted", "invalid_field_value", "connection_failed"] as const;

type ConnectFailure =
  | "billing_check_failed"
  | "no_working_login"
  | "login_not_matched"
  | "login_list_failed"
  | "unexpected_error"
  | "refused_other"
  | (typeof LOGGED_REFUSALS)[number];

function refusalLogWord({ error, details }: { error: string; details: readonly string[] }): ConnectFailure {
  return LOGGED_REFUSALS.find((word) => word === error || details.includes(word)) ?? "refused_other";
}

/** `connect_failed` tells the person little, so the server log says which step it was. */
function connectFailed(reason: ConnectFailure): string {
  warnSync("zernio login not finished", { reason });
  return zernioErrorPath("connect_failed");
}

/**
 * Zernio's error word as one of ours. Its message is never shown or logged.
 * `details` are Meta's own words, which Zernio passes on when it has them.
 */
function refusal({ error, details }: { error: string; details: readonly string[] }): ZernioConnectError {
  if (details.includes("user_denied") || details.includes("access_denied")) return "cancelled";
  // The Business Login answers `invalid_field_value` and puts the cause in `error_reason`.
  if (details.includes("ad_accounts_not_granted")) return "no_ad_accounts";
  if (details.includes("reconnect_mismatch")) return "reconnect_mismatch";
  switch (error) {
    // Meta ended the login without an account: the person closed or declined it.
    case "oauth_denied":
    case "meta_ads_authorization_denied":
    case "access_denied":
    case "user_denied":
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "no_facebook_pages":
      return "no_facebook_pages";
    case "reconnect_required":
      return "reconnect_required";
    case "invalid_state":
    case "facebook_invalid_state":
      return "state_invalid";
    case "payment_required":
    case "ads_addon_required": {
      // Our own Zernio plan: only the operator can fix it.
      reportServerError(new ZernioError({ reason: "account_problem", httpStatus: null }), {
        code: "zernio_account_problem",
        route: "/api/meta/zernio/callback",
        routeType: "route",
      });
      return "unavailable";
    }
    default:
      return "connect_failed";
  }
}
