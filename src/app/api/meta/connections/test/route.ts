import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { apiError, findManageableConnection, readJson, requireUser } from "@/lib/api/http";
import { requireActiveBilling } from "@/lib/billing/guard";
import { CSV_ONLY_MESSAGE } from "@/lib/meta/connection-mode";
import { testMetaConnection } from "@/lib/meta/sync-service";
import { isZernioEnabled, zernioDisabledResponse } from "@/lib/zernio/env";

/**
 * POST /api/meta/connections/test (Owner/Admin)
 * Makes one read-only level=ad Insights call for yesterday, with the saved
 * token or the workspace's "Connect Meta" login. Writes no metrics.
 * Body: { connection_id, workspace_id? } (with workspace_id, a connection of
 * another workspace is a 404, even one the caller also manages)
 * A CSV-only account is a 422 with reason `csv_only`; a "Connect Meta" account
 * on a server without `ZERNIO_API_KEY` a 503 with reason `zernio_disabled`.
 */

const bodySchema = z.object({
  connection_id: z.coerce.number().int().positive(),
  workspace_id: z.coerce.number().int().positive().optional(),
});

export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;

  const found = await findManageableConnection(auth.supabase, body.data.connection_id, body.data.workspace_id);
  if (found.kind === "error") return found.response;
  const paused = await requireActiveBilling({ supabase: auth.supabase, workspaceId: found.connection.workspace_id });
  if (paused !== null) return paused;
  // Before the admin client or any provider call, so nothing changes.
  if (found.connection.mode === "csv_only") return apiError("unprocessable", CSV_ONLY_MESSAGE, { reason: "csv_only" });
  if (found.connection.provider === "zernio" && !isZernioEnabled()) return zernioDisabledResponse();

  const result = await testMetaConnection(found.connection.id);
  switch (result.kind) {
    case "ok":
      return NextResponse.json({
        ok: true,
        account: { currency: result.account.currency, timezone_name: result.account.timezoneName },
        sample_rows: result.sampleRows,
        max_util_pct: result.usage?.maxUtilPct ?? null,
      });
    case "failed":
      switch (result.reason) {
        case "no_token":
          return apiError("unprocessable", result.error, { reason: result.reason });
        case "throttle":
          return apiError("throttled", result.error, { reason: result.reason });
        case "auth":
        case "permission":
        case "other":
          return apiError("upstream_error", result.error, { reason: result.reason });
        default: {
          const unreachable: never = result.reason;
          return unreachable;
        }
      }
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}
