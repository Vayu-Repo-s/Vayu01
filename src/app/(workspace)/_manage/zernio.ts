import type { MetaConnectionProvider } from "@/lib/meta/connection-mode";
import type { ZernioConnectError } from "@/lib/zernio/return-path";
import { api, ApiError } from "./shared";

export type ZernioAdAccount = {
  id: string;
  name: string | null;
  currency: string | null;
  account_status: number | string | null;
  selectable: boolean;
  already_connected: boolean;
  connection: { id: number; provider: MetaConnectionProvider } | null;
};

export type ZernioAccountsResponse = {
  connected: boolean;
  accounts: ZernioAdAccount[];
};

export type ZernioStartResponse = {
  url: string;
  already_connected: boolean;
};

export type ZernioConnectedAccount = {
  id: number;
  ad_account_id: string;
  display_name: string | null;
};

export type ZernioConnectResponse<TConnection = ZernioConnectedAccount> = {
  connection: TConnection;
};

export type DisconnectConnectionResponse<TConnection = ZernioConnectedAccount> = {
  connection: TConnection;
  zernio_access_removed: boolean | null;
};

export type RemoveZernioAccessResponse = {
  zernio_access_removed: boolean;
};

export type ZernioReturnIntent =
  | { kind: "none"; selectIntegrations: boolean }
  | { kind: "pick"; selectIntegrations: true; workspaceId: number }
  | { kind: "wrong_workspace"; selectIntegrations: true; targetWorkspaceId: number | null; message: string }
  | { kind: "error"; selectIntegrations: true; code: string; message: string; canReconnect: boolean };

const ZERNIO_ERROR_COPY: Record<ZernioConnectError, string> = {
  cancelled: "Meta sign-in was cancelled. Nothing was saved.",
  no_facebook_pages:
    "Your Facebook account needs at least one Facebook Page before Meta lets you connect ad accounts.",
  no_ad_accounts:
    "Meta didn't share any ad accounts. Make sure your Facebook login has a Meta business portfolio, try again and select an ad account in Facebook's window, or use a manual token or CSV import.",
  reconnect_mismatch:
    "That Facebook account doesn't share any ad accounts with the current Meta login. Disconnect first, then connect again.",
  state_invalid: "That Meta sign-in session expired or did not match. Click Connect Meta to try again.",
  forbidden: "You don't have permission to connect Meta accounts in this workspace.",
  billing_required: "This workspace's plan is paused. Resume billing before connecting a Meta ad account.",
  reconnect_required: "Your Meta sign-in needs to be refreshed. Click Reconnect to sign in again.",
  unavailable:
    "Connect Meta is temporarily unavailable. Try again shortly, or use a manual token or CSV import.",
  connect_failed: "Could not finish connecting to Meta. Try again.",
};

const ZERNIO_ERROR_MAP = new Map<string, string>(Object.entries(ZERNIO_ERROR_COPY));

export function zernioCallbackErrorMessage(code: string): { message: string; canReconnect: boolean } {
  const known = ZERNIO_ERROR_MAP.get(code) ?? ZERNIO_ERROR_COPY.connect_failed;
  return { message: known, canReconnect: code === "reconnect_required" };
}

/**
 * Validates that a `POST /api/meta/zernio/start` redirect target is either a
 * safe same-origin relative path (starting with `/` and never `//`) or an
 * explicit `https://` URL. Rejects `http:`, `javascript:`, `data:`, protocol-
 * relative URLs, and whitespace/control characters.
 */
export function safeZernioRedirectUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw !== raw.trim()) return null;
  if (/[\u0000-\u001F\u007F]/.test(raw)) return null;
  if (raw.startsWith("/")) {
    if (raw.startsWith("//") || raw.startsWith("/\\")) return null;
    try {
      const parsed = new URL(raw, "https://vayu.invalid");
      return parsed.origin === "https://vayu.invalid" ? raw : null;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && parsed.hostname.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function parseZernioReturnParams(
  params: URLSearchParams,
  activeWorkspaceId: number,
): ZernioReturnIntent {
  const selectIntegrations =
    params.get("tab") === "integrations" ||
    params.has("zernio") ||
    params.has("zernio_error");

  const errorCode = params.get("zernio_error")?.trim();
  if (errorCode) {
    const { message, canReconnect } = zernioCallbackErrorMessage(errorCode);
    return { kind: "error", selectIntegrations: true, code: errorCode, message, canReconnect };
  }

  if (params.get("zernio") === "pick") {
    const rawWorkspace = params.get("workspace")?.trim() ?? "";
    const parsedWorkspace = /^\d+$/.test(rawWorkspace) ? Number(rawWorkspace) : null;
    if (parsedWorkspace !== null && parsedWorkspace === activeWorkspaceId) {
      return { kind: "pick", selectIntegrations: true, workspaceId: activeWorkspaceId };
    }
    return {
      kind: "wrong_workspace",
      selectIntegrations: true,
      targetWorkspaceId: parsedWorkspace,
      message:
        "Meta sign-in finished for a different workspace. Switch to that workspace and open Data & Settings to pick an ad account.",
    };
  }

  return { kind: "none", selectIntegrations };
}

export function hasZernioReturnParams(params: URLSearchParams): boolean {
  return params.has("zernio") || params.has("zernio_error") || params.has("workspace");
}

/** Removes handled Zernio return params while keeping `tab` and any other params intact. */
export function stripZernioQueryParams(href: string): string {
  const url = new URL(href, "https://vayu.invalid");
  url.searchParams.delete("zernio");
  url.searchParams.delete("zernio_error");
  url.searchParams.delete("workspace");
  return `${url.pathname}${url.search}${url.hash}`;
}

export function zernioSwitchLabel(provider: MetaConnectionProvider): string | null {
  if (provider === "meta_token") return "Switch from manual";
  if (provider === "csv_only") return "Switch from CSV";
  return null;
}

export function zernioUnavailableReason(accountStatus: number | string | null): string {
  if (accountStatus === 2 || accountStatus === "DISABLED") return "Unavailable · disabled in Meta";
  if (accountStatus === 3 || accountStatus === "UNSETTLED") return "Unavailable · unsettled in Meta";
  if (accountStatus === 100 || accountStatus === "PENDING_CLOSURE") return "Unavailable · pending closure";
  if (accountStatus === 101 || accountStatus === "CLOSED") return "Unavailable · closed in Meta";
  return "Unavailable in Meta";
}

export const PENDING_REMOVAL_MESSAGE =
  "Disconnected in Vayu, but Facebook access couldn't be removed yet — click Finish removing Facebook access to retry.";

export const PENDING_REMOVAL_RETRY_FAILED =
  "Facebook access still couldn't be removed. Try again in a moment.";

export const PENDING_REMOVAL_SUCCESS = "Facebook access removed.";

export function disconnectSuccessMessage(zernioAccessRemoved: boolean | null): string | null {
  if (zernioAccessRemoved === false) return null;
  return "Disconnected from Meta. Switched to CSV-only and kept all existing ads and metrics.";
}

export async function startZernioConnect(
  {
    workspaceId,
    reconnect = false,
    signal,
    request = api,
  }: {
    workspaceId: number;
    reconnect?: boolean;
    signal?: AbortSignal;
    request?: typeof api;
  },
): Promise<{ url: string; alreadyConnected: boolean }> {
  const body = reconnect ? { workspace_id: workspaceId, reconnect: true } : { workspace_id: workspaceId };
  const result = await request<ZernioStartResponse>("/api/meta/zernio/start", "POST", body, signal);
  const safeUrl = safeZernioRedirectUrl(result?.url);
  if (!safeUrl) {
    throw new ApiError("Could not open Meta sign-in. Try again.");
  }
  return { url: safeUrl, alreadyConnected: Boolean(result.already_connected) };
}

export function fetchZernioAccounts(
  workspaceId: number,
  signal?: AbortSignal,
  request: typeof api = api,
): Promise<ZernioAccountsResponse> {
  return request<ZernioAccountsResponse>(
    `/api/meta/zernio/accounts?workspace_id=${workspaceId}`,
    "GET",
    undefined,
    signal,
  );
}

export async function connectZernioAdAccount<TConnection = ZernioConnectedAccount>({
  workspaceId,
  adAccountId,
  signal,
  request = api,
}: {
  workspaceId: number;
  adAccountId: string;
  signal?: AbortSignal;
  request?: typeof api;
}): Promise<TConnection> {
  const result = await request<ZernioConnectResponse<TConnection>>(
    "/api/meta/zernio/connect",
    "POST",
    { workspace_id: workspaceId, ad_account_id: adAccountId },
    signal,
  );
  return result.connection;
}

export async function startConnectedAccountSync({
  connection,
  workspaceId,
  request = api,
}: {
  connection: ZernioConnectedAccount;
  workspaceId: number;
  request?: typeof api;
}): Promise<void> {
  try {
    await request("/api/meta/sync", "POST", {
      connection_id: connection.id,
      workspace_id: workspaceId,
    });
  } catch (error) {
    const detail =
      error instanceof ApiError
        ? error.message
        : "Could not start the initial sync. Click Sync now to retry.";
    throw new ApiError(
      `Connected ${connection.display_name ?? connection.ad_account_id}, but could not start sync: ${detail}`,
    );
  }
}

export function disconnectMetaConnection<TConnection = ZernioConnectedAccount>({
  connectionId,
  workspaceId,
  signal,
  request = api,
}: {
  connectionId: number;
  workspaceId: number;
  signal?: AbortSignal;
  request?: typeof api;
}): Promise<DisconnectConnectionResponse<TConnection>> {
  return request<DisconnectConnectionResponse<TConnection>>(
    `/api/meta/connections/${connectionId}/disconnect`,
    "POST",
    { workspace_id: workspaceId },
    signal,
  );
}

export function removeZernioAccess({
  workspaceId,
  signal,
  request = api,
}: {
  workspaceId: number;
  signal?: AbortSignal;
  request?: typeof api;
}): Promise<RemoveZernioAccessResponse> {
  return request<RemoveZernioAccessResponse>(
    "/api/meta/zernio/remove-access",
    "POST",
    { workspace_id: workspaceId },
    signal,
  );
}
