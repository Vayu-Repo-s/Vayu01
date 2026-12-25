import "server-only";
import { readZernioBinding } from "@/lib/zernio/binding";
import { createZernioClient, ZERNIO_MESSAGES, ZernioError, type ZernioClient } from "@/lib/zernio/client";
import { getZernioApiKey, ZERNIO_DISABLED_MESSAGE } from "@/lib/zernio/env";
import { hydrateZernioAds } from "@/lib/zernio/hydrate";
import type { Db } from "./bookkeeping";
import type { MetaConnectionProvider } from "./connection-mode";
import type { DateRange } from "./dates";
import { getMetaEnv } from "./env";
import { createGraphClient, MetaApiError, type GraphClient } from "./graph";
import { hydrateAds, type HydrationResult } from "./hydrate";
import { INSIGHTS_FIELDS } from "./insights";
import type { UsageGuard } from "./rate-limit";

/**
 * Where a connection's Meta data comes from. Both sources give the sync the
 * same raw `level=ad` Insights rows, so parsing, saving, back-off and
 * bookkeeping are shared:
 *  - `meta_token`: a pasted token, straight from the Graph API;
 *  - `zernio`: the workspace's "Connect Meta" login, through Zernio.
 */

export const NO_TOKEN_MESSAGE = "No Meta access token saved for this connection.";

export type MetaSource = {
  readAccount(): Promise<{ currency: string | null; timezoneName: string | null }>;
  /** Daily ad rows as Meta returns them, one page at a time. */
  insightsPages(range: DateRange): AsyncGenerator<unknown[], void, undefined>;
  /** Rows in one small read of yesterday, to test the connection. */
  sampleInsights(): Promise<number>;
  hydrate(args: { deliveredAdIds: readonly string[] }): Promise<HydrationResult>;
};

type SourceConnection = { id: number; workspace_id: number; ad_account_id: string; provider: MetaConnectionProvider };

export type OpenedSource =
  | { kind: "ready"; source: MetaSource }
  /** Nothing to read with; `message` is safe to show. */
  | { kind: "unavailable"; message: string };

export async function openMetaSource({
  db,
  connection,
  guard,
  fetchImpl,
  sleep,
}: {
  db: Db;
  connection: SourceConnection;
  guard: UsageGuard;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<OpenedSource> {
  const { workspace_id: workspaceId, ad_account_id: adAccountId } = connection;
  switch (connection.provider) {
    case "csv_only":
      return { kind: "unavailable", message: NO_TOKEN_MESSAGE };
    case "meta_token": {
      const { data: token, error } = await db.rpc("get_meta_token", { p_connection_id: connection.id });
      if (error || !token) return { kind: "unavailable", message: "Could not read the Meta access token." };
      const env = getMetaEnv();
      const graph = createGraphClient({
        accessToken: token,
        version: env.META_GRAPH_VERSION,
        appSecret: env.META_APP_SECRET ?? null,
        fetchImpl,
        sleep,
        onUsage: guard.record,
      });
      return { kind: "ready", source: graphSource({ db, graph, guard, workspaceId, adAccountId }) };
    }
    case "zernio": {
      const apiKey = getZernioApiKey();
      if (apiKey === null) return { kind: "unavailable", message: ZERNIO_DISABLED_MESSAGE };
      // The login is the workspace's own, looked up by the connection's workspace.
      const binding = await readZernioBinding({ db, workspaceId });
      if (binding === null || binding.accountId === null) return { kind: "unavailable", message: ZERNIO_MESSAGES.reconnect };
      const client = createZernioClient({ apiKey, fetchImpl, sleep, onUsage: guard.record });
      return {
        kind: "ready",
        source: zernioSource({ db, client, guard, workspaceId, adAccountId, accountId: binding.accountId, sleep }),
      };
    }
    default: {
      const unreachable: never = connection.provider;
      return unreachable;
    }
  }
}

/** What to tell people about a refused login; null for any other failure. */
export function sourceErrorMessage({ provider, error }: { provider: MetaConnectionProvider; error: unknown }): string | null {
  // Zernio errors already say what to do.
  if (provider !== "meta_token" || !(error instanceof MetaApiError)) return null;
  if (error.kind === "auth") return "The Meta access token is invalid or expired. Save a new token for this connection.";
  if (error.kind === "permission") return "The Meta token lacks permission for this ad account (needs ads_read).";
  return null;
}

function graphSource({
  db,
  graph,
  guard,
  workspaceId,
  adAccountId,
}: {
  db: Db;
  graph: GraphClient;
  guard: UsageGuard;
  workspaceId: number;
  adAccountId: string;
}): MetaSource {
  return {
    async readAccount() {
      const raw = await graph.get(adAccountId, { fields: "name,currency,timezone_name,account_status" });
      const field = (key: string): string | null => {
        const value: unknown = raw !== null && typeof raw === "object" ? Reflect.get(raw, key) : null;
        return typeof value === "string" && value !== "" ? value : null;
      };
      return { currency: field("currency"), timezoneName: field("timezone_name") };
    },
    insightsPages: (range) =>
      graph.paginate(`${adAccountId}/insights`, {
        level: "ad",
        time_increment: 1,
        time_range: JSON.stringify(range),
        fields: INSIGHTS_FIELDS.join(","),
        use_unified_attribution_setting: true,
        limit: 500,
      }),
    async sampleInsights() {
      const page = await graph.get(`${adAccountId}/insights`, {
        level: "ad",
        date_preset: "yesterday",
        time_increment: 1,
        fields: "ad_id,date_start,spend,impressions",
        limit: 5,
      });
      const data: unknown = page !== null && typeof page === "object" ? Reflect.get(page, "data") : null;
      return Array.isArray(data) ? data.length : 0;
    },
    hydrate: ({ deliveredAdIds }) => hydrateAds({ db, graph, guard, workspaceId, adAccountId, deliveredAdIds, listActive: true }),
  };
}

function zernioSource({
  db,
  client,
  guard,
  workspaceId,
  adAccountId,
  accountId,
  sleep,
}: {
  db: Db;
  client: ZernioClient;
  guard: UsageGuard;
  workspaceId: number;
  adAccountId: string;
  accountId: string;
  sleep?: (ms: number) => Promise<void>;
}): MetaSource {
  return {
    async readAccount() {
      const account = await client.findAdAccount({ accountId, adAccountId });
      if (account === null) throw new ZernioError({ reason: "forbidden", httpStatus: null });
      return { currency: account.currency, timezoneName: account.timezoneName };
    },
    insightsPages: ({ since, until }) => client.insightsPages({ accountId, adAccountId, since, until, fields: INSIGHTS_FIELDS }),
    async sampleInsights() {
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const pages = client.insightsPages({
        accountId,
        adAccountId,
        since: yesterday,
        until: yesterday,
        fields: ["ad_id", "date_start", "spend", "impressions"],
        limit: 5,
      });
      const first = await pages.next();
      return first.done === true ? 0 : first.value.length;
    },
    hydrate: ({ deliveredAdIds }) =>
      hydrateZernioAds({
        db,
        client,
        workspaceId,
        accountId,
        adAccountId,
        deliveredAdIds,
        managementUtilPct: () => guard.utilPct("management"),
        sleep,
      }),
  };
}
