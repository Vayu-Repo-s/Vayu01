import "server-only";
import type { Db } from "@/lib/meta/bookkeeping";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { clearRemovedLogin, readPendingRemoval } from "./binding";
import { createZernioClient } from "./client";
import { getZernioApiKey } from "./env";

/**
 * Remove at Zernio the login no connection of the workspace uses any more.
 * True when it is gone, false when that didn't work (it stays pending, so the
 * next call retries), null when there was nothing to remove. Vayu has let go
 * of the login already, so a failure is reported, never thrown.
 */
export async function removePendingLogin({
  db,
  workspaceId,
  route,
}: {
  db: Db;
  workspaceId: number;
  route: string;
}): Promise<boolean | null> {
  try {
    // Read right before the removal: a new sign-in can bring the same login back.
    const accountId = await readPendingRemoval({ db, workspaceId });
    if (accountId === null) return null;
    const apiKey = getZernioApiKey();
    if (apiKey === null) return false;
    await createZernioClient({ apiKey }).removeLogin(accountId);
    await clearRemovedLogin({ db, workspaceId, accountId });
    return true;
  } catch (error) {
    reportServerError(error, { code: "zernio_disconnect_failed", route, routeType: "route" });
    return false;
  }
}
