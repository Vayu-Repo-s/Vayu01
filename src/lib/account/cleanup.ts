import "server-only";
import { z } from "zod";
import { AVATAR_BUCKET } from "@/lib/avatars/avatars";
import { getBillingConfig } from "@/lib/billing/config";
import { endSubscription } from "@/lib/billing/dodo";
import type { Db } from "@/lib/meta/bookkeeping";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createZernioClient, ZernioError } from "@/lib/zernio/client";
import { getZernioApiKey } from "@/lib/zernio/env";

/**
 * What a deletion still has to remove outside the database (Migration 32,
 * `private.pending_cleanup`): stored photos, a subscription, a Zernio profile.
 * The deletion itself has been saved by then, so nothing here throws. A job
 * that fails stays in the table and is taken again later.
 */

const jobSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("storage_objects"),
    payload: z.strictObject({ bucket: z.literal(AVATAR_BUCKET), paths: z.array(z.string().min(1)).min(1).max(1000) }),
  }),
  z.object({
    kind: z.literal("dodo_cancel"),
    payload: z.strictObject({ subscription_id: z.string().min(1) }),
  }),
  z.object({
    kind: z.literal("zernio_profile"),
    payload: z.strictObject({ profile_id: z.string().min(1).nullable(), account_ids: z.array(z.string().min(1)) }),
  }),
]);
type Job = z.infer<typeof jobSchema>;

const claimedSchema = z.array(z.looseObject({ id: z.number().int().positive() }));

/** `reason` is a fixed word: it is stored and must never carry an id or a provider's text. */
class CleanupError extends Error {
  readonly reason: string;
  constructor({ reason, cause }: { reason: string; cause?: unknown }) {
    super(`Cleanup failed: ${reason}`, { cause });
    this.name = "CleanupError";
    this.reason = reason;
  }
}

async function runJob({ db, job }: { db: Db; job: Job }): Promise<void> {
  switch (job.kind) {
    case "storage_objects": {
      const { error } = await db.storage.from(job.payload.bucket).remove(job.payload.paths);
      if (error) throw new CleanupError({ reason: "storage_failed", cause: error });
      return;
    }
    case "dodo_cancel": {
      const billing = getBillingConfig();
      if (billing.kind !== "enabled") throw new CleanupError({ reason: `billing_${billing.kind}` });
      try {
        await endSubscription({ provider: billing.provider, subscriptionId: job.payload.subscription_id });
      } catch (cause) {
        throw new CleanupError({ reason: "dodo_failed", cause });
      }
      return;
    }
    case "zernio_profile": {
      const apiKey = getZernioApiKey();
      if (apiKey === null) throw new CleanupError({ reason: "zernio_disabled" });
      const zernio = createZernioClient({ apiKey });
      const { profile_id: profileId, account_ids: known } = job.payload;
      try {
        // Also a login nobody finished connecting, which our database never saw.
        const listed = profileId === null ? [] : await zernio.listProfileAccountIds(profileId);
        for (const accountId of new Set([...known, ...listed])) await zernio.removeLogin(accountId);
        if (profileId !== null) await zernio.removeProfile(profileId);
      } catch (cause) {
        throw new CleanupError({ reason: cause instanceof ZernioError ? `zernio_${cause.reason}` : "zernio_failed", cause });
      }
      return;
    }
    default: {
      const unreachable: never = job;
      return unreachable;
    }
  }
}

/** True once the job is done and gone from the table. */
async function runClaimed({ db, row, route }: { db: Db; row: { id: number }; route: string }): Promise<boolean> {
  try {
    const job = jobSchema.safeParse(row);
    if (!job.success) throw new CleanupError({ reason: "invalid_job" });
    await runJob({ db, job: job.data });
  } catch (error) {
    reportServerError(error, { code: "pending_cleanup_failed", route, routeType: "route" });
    const reason = error instanceof CleanupError ? error.reason : "unexpected";
    const { error: saveError } = await db.rpc("finish_pending_cleanup", { p_id: row.id, p_error: reason });
    if (saveError) reportServerError(saveError, { code: "pending_cleanup_failed", route, routeType: "route" });
    return false;
  }
  // If this fails the job runs once more, which every kind allows.
  const { error } = await db.rpc("finish_pending_cleanup", { p_id: row.id });
  if (error) reportServerError(error, { code: "pending_cleanup_failed", route, routeType: "route" });
  return true;
}

async function claimAndRun({ db, ids, route }: { db: Db; ids?: readonly number[]; route: string }): Promise<ReadonlySet<number>> {
  try {
    const { data, error } = await db.rpc("claim_pending_cleanup", ids === undefined ? {} : { p_ids: [...ids], p_limit: ids.length });
    if (error) throw error;
    const rows = claimedSchema.parse(data);
    const done = await Promise.all(rows.map(async (row) => ((await runClaimed({ db, row, route })) ? [row.id] : [])));
    return new Set(done.flat());
  } catch (error) {
    reportServerError(error, { code: "pending_cleanup_failed", route, routeType: "route" });
    return new Set();
  }
}

/** Run these jobs now. Returns the ones that are done; the rest are tried again later. */
export async function runCleanup({ db, ids, route }: { db: Db; ids: readonly number[]; route: string }): Promise<ReadonlySet<number>> {
  return ids.length === 0 ? new Set() : claimAndRun({ db, ids, route });
}

/** Try again what failed a while ago, for any workspace or account. */
export async function retryPendingCleanup({ db, route }: { db: Db; route: string }): Promise<void> {
  await claimAndRun({ db, route });
}
