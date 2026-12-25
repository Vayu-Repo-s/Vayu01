import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { apiError, readJson, requireManager, requireUser } from "@/lib/api/http";
import { getAppOrigin } from "@/lib/auth/redirects";
import { requireActiveBilling } from "@/lib/billing/guard";
import { createAdminClient } from "@/lib/supabase/admin";
import { ensureZernioProfile, readZernioBinding, saveZernioLogin } from "@/lib/zernio/binding";
import { createZernioClient } from "@/lib/zernio/client";
import { getZernioApiKey, zernioDisabledResponse } from "@/lib/zernio/env";
import { newState, setStateCookie, STATE_PARAM } from "@/lib/zernio/login-state";
import { zernioErrorResponse } from "@/lib/zernio/responses";
import { zernioPickPath } from "@/lib/zernio/return-path";

/**
 * POST /api/meta/zernio/start (Owner/Admin): "Connect Meta".
 * Body: { workspace_id, reconnect? } (`reconnect: true` asks for a new
 * Facebook login even while the current one works)
 *
 * 200 { url, already_connected }: send the browser to `url`. That is Facebook's
 * read-only (`ads_read`) Business Login, or our own ad account picker when the
 * workspace is signed in already. Zernio ids are never taken from the request.
 */
const bodySchema = z.strictObject({
  workspace_id: z.coerce.number().int().positive(),
  reconnect: z.boolean().default(false),
});

export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;
  const { supabase, userId } = auth;
  const workspaceId = body.data.workspace_id;

  const manager = await requireManager({ supabase, userId, workspaceId });
  if (manager.kind === "error") return manager.response;
  const paused = await requireActiveBilling({ supabase, workspaceId });
  if (paused !== null) return paused;
  const apiKey = getZernioApiKey();
  if (apiKey === null) return zernioDisabledResponse();
  const origin = getAppOrigin();
  if (origin === undefined) return apiError("unavailable", "Set APP_URL on this server to use Connect Meta.", { reason: "app_url_missing" });

  const db = createAdminClient();
  const client = createZernioClient({ apiKey });
  try {
    const profileId = await ensureZernioProfile({ db, client, workspaceId });

    if (!body.data.reconnect) {
      const logins = await client.listLogins(profileId);
      const saved = (await readZernioBinding({ db, workspaceId }))?.accountId;
      const login = logins.length === 1 ? logins[0] : logins.find((l) => l.id === saved);
      if (login !== undefined) {
        await saveZernioLogin({ db, workspaceId, profileId, accountId: login.id });
        return NextResponse.json({ url: zernioPickPath(workspaceId), already_connected: true });
      }
    }

    const state = newState();
    const url = await client.startLogin({ profileId, redirectUrl: `${origin}/api/meta/zernio/callback?${STATE_PARAM}=${state}` });
    const response = NextResponse.json({ url, already_connected: false });
    setStateCookie({ response, value: { state, workspaceId, userId, zernioProfileId: profileId } });
    return response;
  } catch (error) {
    return zernioErrorResponse({ error, route: "/api/meta/zernio/start" });
  }
}
