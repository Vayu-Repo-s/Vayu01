/**
 * Pure planning for an idempotent import: turn daily ad rows into the
 * distinct campaign / ad set / ad entities to upsert first, then the metric
 * rows. Deterministic (sorted), so re-running the same input produces the same
 * writes, and duplicates are collapsed so one upsert batch never touches the
 * same conflict key twice (Postgres rejects that).
 */
import type { AdRankings, DailyAdRow } from "./types";

export type PlannedCampaign = { metaCampaignId: string; name: string };
export type PlannedAdSet = { metaAdSetId: string; metaCampaignId: string; name: string };
export type PlannedAd = {
  metaAdId: string;
  metaAdSetId: string;
  metaCampaignId: string;
  name: string;
  /** Latest-day rankings seen for the ad, if any (Graph rows only). */
  rankings: AdRankings | null;
};

export type ImportPlan =
  | {
      kind: "ok";
      campaigns: PlannedCampaign[];
      adSets: PlannedAdSet[];
      ads: PlannedAd[];
      /** One row per (ad, date), sorted by ad then date. */
      days: DailyAdRow[];
    }
  | { kind: "conflict"; errors: string[] };

const byKey = <T>(key: (item: T) => string) => (a: T, b: T) => key(a).localeCompare(key(b));

/**
 * Last write wins for names (rows are processed in date order, so the newest
 * name sticks). An ad that moves between ad sets / campaigns within one batch
 * is a conflict: Meta never re-parents ads, so it means corrupt input.
 */
export function planImport(rows: readonly DailyAdRow[]): ImportPlan {
  const ordered = [...rows].sort(byKey((r) => `${r.date}|${r.metaAdId}`));
  const campaigns = new Map<string, PlannedCampaign>();
  const adSets = new Map<string, PlannedAdSet>();
  const ads = new Map<string, PlannedAd>();
  const days = new Map<string, DailyAdRow>();
  const errors: string[] = [];

  for (const row of ordered) {
    campaigns.set(row.metaCampaignId, { metaCampaignId: row.metaCampaignId, name: row.campaignName });

    const existingSet = adSets.get(row.metaAdSetId);
    if (existingSet && existingSet.metaCampaignId !== row.metaCampaignId) {
      errors.push(`Ad set ${row.metaAdSetId} appears under campaigns ${existingSet.metaCampaignId} and ${row.metaCampaignId}.`);
      continue;
    }
    adSets.set(row.metaAdSetId, { metaAdSetId: row.metaAdSetId, metaCampaignId: row.metaCampaignId, name: row.adSetName });

    const existingAd = ads.get(row.metaAdId);
    if (existingAd && existingAd.metaAdSetId !== row.metaAdSetId) {
      errors.push(`Ad ${row.metaAdId} appears under ad sets ${existingAd.metaAdSetId} and ${row.metaAdSetId}.`);
      continue;
    }
    ads.set(row.metaAdId, {
      metaAdId: row.metaAdId,
      metaAdSetId: row.metaAdSetId,
      metaCampaignId: row.metaCampaignId,
      name: row.adName,
      rankings: row.rankings ?? existingAd?.rankings ?? null,
    });

    const dayKey = `${row.metaAdId}|${row.date}`;
    if (days.has(dayKey)) {
      errors.push(`Ad ${row.metaAdId} has more than one row for ${row.date}.`);
      continue;
    }
    days.set(dayKey, row);
  }

  if (errors.length > 0) return { kind: "conflict", errors: errors.slice(0, 20) };
  return {
    kind: "ok",
    campaigns: [...campaigns.values()].sort(byKey((c) => c.metaCampaignId)),
    adSets: [...adSets.values()].sort(byKey((s) => s.metaAdSetId)),
    ads: [...ads.values()].sort(byKey((a) => a.metaAdId)),
    days: [...days.values()].sort(byKey((d) => `${d.metaAdId}|${d.date}`)),
  };
}

/** Split into fixed-size chunks for batched upserts. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
