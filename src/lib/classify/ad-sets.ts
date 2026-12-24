import "server-only";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { selectAll } from "@/lib/api/http";
import { broadcastMetricsUpdated } from "@/lib/realtime/broadcast";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Database } from "@/lib/supabase/database.types";
import { getTypesafeApiKey } from "./env";
import {
  AUTO_LINK_CHOICE_THRESHOLD,
  AUTO_LINK_NOUL_THRESHOLD,
  QUESTION_SET_VERSION,
  REVIEW_NOUL_THRESHOLD,
  TYPESAFE_MODEL,
  editorIdFromKey,
  editorKey,
} from "./questions";
import { askEditorQuestions, type EditorAnswer, type RosterEntry } from "./typesafe";

/**
 * Auto-classifies a workspace's unlinked ad sets to editors with TypeSafe.
 *
 * Runs with the admin client: callers must have authorised the workspace
 * (an Owner/Admin route) or be a trusted job (the Meta sync).
 *
 * Ad sets of CSV-only accounts (no saved token) are never read here, so
 * their names never leave for TypeSafe.
 *
 * An ad set is skipped when it (or its campaign) has an active link, when an
 * ad-set link on it was ever unlinked (a person decided; the AI never
 * re-links it), or when its cached answer is for the same name and roster
 * and did not error. A confident answer inserts an `auto_ai` ad-set link with
 * no product; a likely one is kept for review; the rest are unmatched.
 */

export const CLASSIFY_CONCURRENCY = 5;
export const CLASSIFY_MAX_PER_CALL = 200;

type Db = SupabaseClient<Database>;

export type ClassifyCounts = {
  /** Ad sets TypeSafe answered for in this call. */
  classified: number;
  auto_linked: number;
  review: number;
  unmatched: number;
  /** TypeSafe errors (cached as `error`, retried next call). */
  errors: number;
  /** Ad sets left alone: linked, unlinked by a person, cached, or linked meanwhile. */
  skipped: number;
  /** Candidates beyond this call's cap, for the next call. */
  remaining: number;
};

export type ClassifyResult =
  | { kind: "skipped"; reason: "no_api_key" }
  | { kind: "ok"; counts: ClassifyCounts }
  | { kind: "failed"; message: string };

export type ClassifyDeps = {
  db?: Db;
  /** undefined: read TYPESAFE_API_KEY; null: no key. */
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  limit?: number;
  now?: () => Date;
};

type ClassificationStatus = "matched" | "review" | "unmatched" | "error";

type Editor = { id: number; display_name: string };
type AdSet = { id: number; campaign_id: number; name: string };
type LinkRow = { scope: "campaign" | "ad_set" | "ad"; campaign_id: number | null; ad_set_id: number | null; unlinked_at: string | null };
type CacheRow = { ad_set_id: number; ad_set_name: string; roster_hash: string; status: string };

/** Changes whenever the active roster, a name, the model or the questions change. */
export function rosterHash(editors: readonly Editor[]): string {
  const roster = [...editors].sort((a, b) => a.id - b.id).map((e) => [e.id, e.display_name]);
  return createHash("sha256")
    .update(JSON.stringify({ model: TYPESAFE_MODEL, version: QUESTION_SET_VERSION, roster }))
    .digest("hex");
}

/** Decide what an answer means. Pure, so the thresholds are easy to test. */
export function decide(answer: Extract<EditorAnswer, { kind: "ok" }>): {
  status: Exclude<ClassificationStatus, "error">;
  editorId: number | null;
} {
  const editorId = answer.choice === null ? null : editorIdFromKey(answer.choice);
  if (
    editorId !== null &&
    answer.noul >= AUTO_LINK_NOUL_THRESHOLD &&
    answer.choiceProbability !== null &&
    answer.choiceProbability >= AUTO_LINK_CHOICE_THRESHOLD
  ) {
    return { status: "matched", editorId };
  }
  if (answer.noul >= REVIEW_NOUL_THRESHOLD) return { status: "review", editorId };
  return { status: "unmatched", editorId: null };
}

const round4 = (value: number | null) => (value === null ? null : Math.round(value * 10_000) / 10_000);

function logClassify(event: string, fields: Record<string, string | number | boolean | null>): void {
  console.info(`[classify] ${event}`, fields);
}

type LoadedState =
  | { kind: "ok"; editors: Editor[]; adSets: AdSet[]; links: LinkRow[]; cache: CacheRow[] }
  | { kind: "error" };

async function loadState(db: Db, workspaceId: number): Promise<LoadedState> {
  const [editors, adSets, links, cache] = await Promise.all([
    selectAll<Editor>((from, to) =>
      db
        .from("editors")
        .select("id, display_name")
        .eq("workspace_id", workspaceId)
        .eq("is_active", true)
        .order("id")
        .range(from, to),
    ),
    selectAll<AdSet>((from, to) =>
      db
        .from("ad_sets")
        .select("id, campaign_id, name, campaigns!inner(meta_connections!inner(id))")
        .eq("workspace_id", workspaceId)
        .not("campaigns.meta_connections.access_token_secret_id", "is", null)
        .order("id")
        .range(from, to),
    ),
    selectAll<LinkRow>((from, to) =>
      db
        .from("editor_ad_links")
        .select("scope, campaign_id, ad_set_id, unlinked_at")
        .eq("workspace_id", workspaceId)
        .in("scope", ["campaign", "ad_set"])
        .order("id")
        .range(from, to),
    ),
    selectAll<CacheRow>((from, to) =>
      db
        .from("ad_set_classifications")
        .select("ad_set_id, ad_set_name, roster_hash, status")
        .eq("workspace_id", workspaceId)
        .order("id")
        .range(from, to),
    ),
  ]);
  if (editors.kind === "error" || adSets.kind === "error" || links.kind === "error" || cache.kind === "error") {
    return { kind: "error" };
  }
  return { kind: "ok", editors: editors.rows, adSets: adSets.rows, links: links.rows, cache: cache.rows };
}

/** True when the ad set (or its campaign) is linked now, or an ad-set link on it was ever unlinked. */
async function isTaken(db: Db, workspaceId: number, adSet: AdSet): Promise<boolean> {
  const { data, error } = await db
    .from("editor_ad_links")
    .select("id")
    .eq("workspace_id", workspaceId)
    .or(
      `and(scope.eq.ad_set,ad_set_id.eq.${adSet.id}),and(scope.eq.campaign,campaign_id.eq.${adSet.campaign_id},unlinked_at.is.null)`,
    )
    .limit(1);
  if (error) throw new Error("Could not re-check the ad set's links.");
  return (data ?? []).length > 0;
}

export async function classifyWorkspaceAdSets({
  workspaceId,
  ...deps
}: { workspaceId: number } & ClassifyDeps): Promise<ClassifyResult> {
  // The key is checked before any database work.
  const apiKey = deps.apiKey === undefined ? getTypesafeApiKey() : deps.apiKey;
  if (apiKey === null) {
    logClassify("skipped", { workspaceId, reason: "no_api_key" });
    return { kind: "skipped", reason: "no_api_key" };
  }

  const db = deps.db ?? createAdminClient();
  const limit = Math.max(0, Math.min(deps.limit ?? CLASSIFY_MAX_PER_CALL, CLASSIFY_MAX_PER_CALL));
  const now = deps.now ?? (() => new Date());
  const counts: ClassifyCounts = { classified: 0, auto_linked: 0, review: 0, unmatched: 0, errors: 0, skipped: 0, remaining: 0 };

  const state = await loadState(db, workspaceId);
  if (state.kind === "error") {
    logClassify("failed", { workspaceId, stage: "load" });
    return { kind: "failed", message: "Could not load ad sets for classification." };
  }
  if (state.editors.length === 0 || state.adSets.length === 0) {
    logClassify("finished", { workspaceId, editors: state.editors.length, adSets: state.adSets.length, ...counts });
    return { kind: "ok", counts };
  }

  const hash = rosterHash(state.editors);
  const roster: RosterEntry[] = state.editors.map((e) => ({ key: editorKey(e.id), name: e.display_name }));
  const activeEditorIds = new Set(state.editors.map((e) => e.id));

  const linkedCampaigns = new Set<number>();
  const blockedAdSets = new Set<number>(); // active or ever-unlinked ad-set links
  for (const link of state.links) {
    if (link.scope === "campaign" && link.unlinked_at === null && link.campaign_id !== null) linkedCampaigns.add(link.campaign_id);
    if (link.scope === "ad_set" && link.ad_set_id !== null) blockedAdSets.add(link.ad_set_id);
  }
  const cache = new Map(state.cache.map((row) => [row.ad_set_id, row]));

  const candidates: AdSet[] = [];
  for (const adSet of state.adSets) {
    const cached = cache.get(adSet.id);
    const cacheValid =
      cached !== undefined && cached.ad_set_name === adSet.name && cached.roster_hash === hash && cached.status !== "error";
    if (blockedAdSets.has(adSet.id) || linkedCampaigns.has(adSet.campaign_id) || cacheValid) counts.skipped += 1;
    else candidates.push(adSet);
  }
  const batch = candidates.slice(0, limit);
  counts.remaining = candidates.length - batch.length;
  logClassify("started", { workspaceId, editors: state.editors.length, candidates: candidates.length, batch: batch.length });

  const linkedIds: number[] = [];

  const cacheWrite = async (
    adSet: AdSet,
    status: ClassificationStatus,
    answer: Extract<EditorAnswer, { kind: "ok" }> | null,
    editorId: number | null,
  ) => {
    const { error } = await db.from("ad_set_classifications").upsert(
      {
        workspace_id: workspaceId,
        ad_set_id: adSet.id,
        ad_set_name: adSet.name,
        roster_hash: hash,
        status,
        suggested_editor_id: editorId !== null && activeEditorIds.has(editorId) ? editorId : null,
        noul_score: round4(answer?.noul ?? null),
        choice_probability: round4(answer?.choiceProbability ?? null),
        model: TYPESAFE_MODEL,
        classified_at: now().toISOString(),
      },
      { onConflict: "workspace_id,ad_set_id" },
    );
    if (error) logClassify("cache write failed", { workspaceId, adSetId: adSet.id, status });
  };

  const classifyOne = async (adSet: AdSet) => {
    const answer = await askEditorQuestions({
      apiKey,
      adSetName: adSet.name,
      roster,
      fetchImpl: deps.fetchImpl,
      sleep: deps.sleep,
    });
    if (answer.kind === "error") {
      counts.errors += 1;
      logClassify("typesafe error", { workspaceId, adSetId: adSet.id, reason: answer.reason, status: answer.status });
      await cacheWrite(adSet, "error", null, null);
      return;
    }
    counts.classified += 1;
    const decision = decide(answer);
    const editorId = decision.editorId !== null && activeEditorIds.has(decision.editorId) ? decision.editorId : null;

    if (decision.status === "matched" && editorId !== null) {
      // A person may have linked or unlinked it while TypeSafe was answering.
      if (await isTaken(db, workspaceId, adSet)) {
        counts.skipped += 1;
        counts.classified -= 1;
        logClassify("skipped linked meanwhile", { workspaceId, adSetId: adSet.id });
        return;
      }
      const { error } = await db.from("editor_ad_links").insert({
        workspace_id: workspaceId,
        editor_id: editorId,
        product_id: null,
        role: "full",
        scope: "ad_set",
        ad_set_id: adSet.id,
        source: "auto_ai",
      });
      if (error) {
        if (error.code === "23505") {
          counts.skipped += 1;
          counts.classified -= 1;
          return;
        }
        counts.errors += 1;
        counts.classified -= 1;
        logClassify("link insert failed", { workspaceId, adSetId: adSet.id, code: error.code ?? null });
        await cacheWrite(adSet, "error", answer, editorId);
        return;
      }
      counts.auto_linked += 1;
      linkedIds.push(adSet.id);
      logClassify("auto-linked", { workspaceId, adSetId: adSet.id, editorId });
      await cacheWrite(adSet, "matched", answer, editorId);
      return;
    }

    const status = decision.status === "matched" ? "review" : decision.status;
    if (status === "review") counts.review += 1;
    else counts.unmatched += 1;
    await cacheWrite(adSet, status, answer, status === "review" ? editorId : null);
  };

  let next = 0;
  const worker = async () => {
    while (next < batch.length) {
      const adSet = batch[next];
      next += 1;
      if (adSet === undefined) return;
      try {
        await classifyOne(adSet);
      } catch {
        counts.errors += 1;
        logClassify("ad set failed", { workspaceId, adSetId: adSet.id });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CLASSIFY_CONCURRENCY, batch.length) }, worker));

  if (linkedIds.length > 0) {
    linkedIds.sort((a, b) => a - b);
    const sent = await broadcastMetricsUpdated({
      db,
      workspaceId,
      payload: { source: "auto_link", linked_at: now().toISOString(), ad_set_ids: linkedIds },
    });
    if (sent.kind === "failed") logClassify("broadcast failed", { workspaceId });
  }
  logClassify("finished", { workspaceId, ...counts });
  return { kind: "ok", counts };
}
