import "server-only";
import type { Db } from "@/lib/meta/bookkeeping";
import { failStep } from "@/lib/meta/store";
import type { ZernioClient } from "./client";

/**
 * Which Zernio profile and Facebook login belong to a workspace
 * (`workspace_zernio`, service role only). This is the tenant boundary: every
 * Zernio call for a workspace takes its ids from here, by the id of a
 * workspace the caller was already allowed to manage.
 */

export type ZernioBinding = {
  externalId: string;
  profileId: string | null;
  accountId: string | null;
};

export async function readZernioBinding({ db, workspaceId }: { db: Db; workspaceId: number }): Promise<ZernioBinding | null> {
  const { data, error } = await db
    .from("workspace_zernio")
    .select("external_id, zernio_profile_id, zernio_account_id")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) failStep("workspace_zernio read", error);
  if (data === null) return null;
  return { externalId: data.external_id, profileId: data.zernio_profile_id, accountId: data.zernio_account_id };
}

/** The workspace's own Zernio profile, created on first use. Two requests at once end with the same one. */
export async function ensureZernioProfile({
  db,
  client,
  workspaceId,
}: {
  db: Db;
  client: Pick<ZernioClient, "ensureProfile">;
  workspaceId: number;
}): Promise<string> {
  let binding = await readZernioBinding({ db, workspaceId });
  if (binding === null) {
    const { error } = await db
      .from("workspace_zernio")
      .upsert({ workspace_id: workspaceId }, { onConflict: "workspace_id", ignoreDuplicates: true });
    if (error) failStep("workspace_zernio insert", error);
    binding = await readZernioBinding({ db, workspaceId });
  }
  if (binding === null) throw new Error("workspace_zernio row missing after insert");
  if (binding.profileId !== null) return binding.profileId;

  // The random external id makes this repeatable: a second call finds the same profile.
  const profileId = await client.ensureProfile(binding.externalId);
  const { error } = await db
    .from("workspace_zernio")
    .update({ zernio_profile_id: profileId })
    .eq("workspace_id", workspaceId)
    .is("zernio_profile_id", null);
  if (error) failStep("workspace_zernio profile update", error);
  const saved = await readZernioBinding({ db, workspaceId });
  if (saved === null || saved.profileId === null) throw new Error("workspace_zernio profile missing after update");
  return saved.profileId;
}

/** Save the login the profile holds. The caller must have checked with Zernio that it is the profile's. */
export async function saveZernioLogin({
  db,
  workspaceId,
  profileId,
  accountId,
}: {
  db: Db;
  workspaceId: number;
  profileId: string;
  accountId: string;
}): Promise<void> {
  // A login that is in use again must not be removed by an earlier disconnect.
  await clearRemovedLogin({ db, workspaceId, accountId });
  const { data, error } = await db
    .from("workspace_zernio")
    .update({ zernio_account_id: accountId })
    .eq("workspace_id", workspaceId)
    .eq("zernio_profile_id", profileId)
    .select("workspace_id");
  if (error) failStep("workspace_zernio login update", error);
  if (data.length !== 1) throw new Error("workspace_zernio login not saved");
}

/** The login that still has to be removed at Zernio, or null. One in use again never has to be. */
export async function readPendingRemoval({ db, workspaceId }: { db: Db; workspaceId: number }): Promise<string | null> {
  const { data, error } = await db
    .from("workspace_zernio")
    .select("zernio_account_id, removing_account_id")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) failStep("workspace_zernio removal read", error);
  if (data === null || data.removing_account_id === data.zernio_account_id) return null;
  return data.removing_account_id;
}

/** This login no longer has to be removed at Zernio: it is gone, or in use again. */
export async function clearRemovedLogin({ db, workspaceId, accountId }: { db: Db; workspaceId: number; accountId: string }): Promise<void> {
  const { error } = await db
    .from("workspace_zernio")
    .update({ removing_account_id: null })
    .eq("workspace_id", workspaceId)
    .eq("removing_account_id", accountId);
  if (error) failStep("workspace_zernio removal update", error);
}
