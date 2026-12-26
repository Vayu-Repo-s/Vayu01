"use client";

import { SyncWindow } from "./sync-window";
import { validSyncDays } from "./sync-days";
import { NativeSelect } from "./native-select";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ChevronDown, FileSpreadsheet, Link2, Plus, RefreshCw, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { trackEvent } from "@/instrumentation-client";
import type { WorkspaceRole } from "@/lib/api/http";
import {
  connectionCapabilities,
  connectionMode,
  type MetaConnectionCapabilities,
  type MetaConnectionMode,
  type MetaConnectionProvider,
} from "@/lib/meta/connection-mode";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import { cn } from "@/lib/utils";
import type { EditableSettings } from "@/lib/workspaces/settings";
import { connectionBody, csvFileError, settingsPatch, syncCoverage, syncBannerStale } from "./model";
import { SectionTabs, type SectionTabItem } from "./section-tabs";
import { api, ApiError, Control, grid, Panel, selectClass, useAction, useResource } from "./shared";
import {
  disconnectSuccessMessage,
  hasZernioReturnParams,
  parseZernioReturnParams,
  PENDING_REMOVAL_MESSAGE,
  PENDING_REMOVAL_RETRY_FAILED,
  PENDING_REMOVAL_SUCCESS,
  removeZernioAccess,
  startConnectedAccountSync,
  startZernioConnect,
  stripZernioQueryParams,
} from "./zernio";
import {
  DisconnectConnectionModal,
  ZernioAccountPickerModal,
  type ZernioConnectedAccount,
} from "./zernio-picker";

type Account = {
  id: number;
  ad_account_id: string;
  display_name: string | null;
  currency: string | null;
  has_token: boolean;
  provider?: MetaConnectionProvider;
  mode?: MetaConnectionMode;
  capabilities?: MetaConnectionCapabilities;
  status: string;
  last_synced_at: string | null;
  last_sync_error: string | null;
  next_sync_allowed_at?: string | null;
  synced_days_count?: number;
  pending_backfill_days?: number;
  pending_hydration_count?: number;
  last_hydration_note?: string | null;
};

type Summary = {
  rows_upserted: number;
  skipped_rows: number;
  ads: number;
  campaigns: number;
  ad_sets: number;
  date_from: string;
  date_to: string;
  warnings: string[];
};

type SettingsTab = "accounts" | "csv" | "scoring";

export function resolveSettingsTab(raw: string | null): SettingsTab {
  if (raw === "csv") return "csv";
  if (raw === "scoring") return "scoring";
  return "accounts";
}

export function connectionProviderOf(
  a: Pick<Account, "provider" | "mode" | "has_token">,
): MetaConnectionProvider {
  if (a.provider) return a.provider;
  if (a.mode === "csv_only") return "csv_only";
  return a.has_token ? "meta_token" : "csv_only";
}

export function connectionModeOf(
  a: Pick<Account, "provider" | "mode" | "has_token">,
): MetaConnectionMode {
  if (a.mode) return a.mode;
  if (a.provider) return connectionMode(a.provider);
  return a.has_token ? "api" : "csv_only";
}

export function connectionCapabilitiesOf(
  a: Pick<Account, "provider" | "mode" | "has_token" | "capabilities">,
): MetaConnectionCapabilities {
  return a.capabilities ?? connectionCapabilities(connectionModeOf(a));
}

export function connectionSourceLabel(
  a: Pick<Account, "provider" | "mode" | "has_token">,
): string {
  const provider = connectionProviderOf(a);
  if (provider === "zernio") return "Connected via Meta";
  if (provider === "meta_token") return "Token saved";
  return "No token";
}

function accountStatusDot(status: string): string {
  if (status === "syncing") return "bg-amber-500";
  if (status === "active" || status === "connected" || status === "ok") return "bg-emerald-500";
  if (status === "error" || status === "failed" || status === "invalid") return "bg-destructive";
  return "bg-muted-foreground/50";
}

function accountStatusTextTone(status: string): string {
  if (status === "syncing") return "text-amber-700 dark:text-amber-300";
  if (status === "active" || status === "connected" || status === "ok")
    return "text-emerald-700 dark:text-emerald-400";
  if (status === "error" || status === "failed" || status === "invalid") return "text-destructive";
  return "text-muted-foreground";
}

function accountStatusLabel(status: string): string {
  if (status === "never_synced") return "Not synced yet";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

/** The connection card's second line: a failed first sync is not "No sync yet". */
export function syncSummary(
  a: Pick<Account, "status" | "last_synced_at" | "last_sync_error" | "mode">,
): string {
  if (a.mode === "csv_only") {
    return "Manual CSV import · No automatic sync";
  }
  if (a.last_synced_at) {
    const when = new Date(a.last_synced_at).toLocaleString();
    return a.status === "error" || a.last_sync_error ? "Last successful sync " + when : "Last sync " + when;
  }
  return a.status === "error" ? "Last sync failed" : "No sync yet";
}

/** Ads whose details and thumbnails still wait for a later sync run. */
export function hydrationNote(
  a: Pick<Account, "status" | "pending_hydration_count" | "last_hydration_note">,
): string | null {
  const pending = a.pending_hydration_count ?? 0;
  if (pending <= 0 || a.status === "syncing") return null;
  const note = a.last_hydration_note?.trim();
  return `Details & thumbnails pending for ${pending} ${pending === 1 ? "ad" : "ads"} — click Sync now to continue.${note ? " " + note : ""}`;
}

/** Meta's rate limit pauses a sync until someone retries it. */
export function pauseNote(a: Pick<Account, "status" | "next_sync_allowed_at">): string | null {
  if (a.status !== "delayed" || !a.next_sync_allowed_at) return null;
  const at = Date.parse(a.next_sync_allowed_at);
  return Number.isFinite(at)
    ? `Paused by Meta rate limit — click Sync now after ${new Date(at).toLocaleString()}.`
    : null;
}

export function metaConnectionTestPayload(connectionId: number, workspaceId: number) {
  return { connection_id: connectionId, workspace_id: workspaceId };
}

export function metaSyncPayload(connectionId: number, workspaceId: number) {
  return { connection_id: connectionId, workspace_id: workspaceId };
}

export function Setup({ workspace, base, role }: { workspace: number; base: string; role?: WorkspaceRole }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const urlTabParam = searchParams.get("tab");
  const [tab, setTab] = useState<SettingsTab>(() => resolveSettingsTab(urlTabParam));
  const [prevUrlTabParam, setPrevUrlTabParam] = useState(urlTabParam);
  if (urlTabParam !== prevUrlTabParam) {
    setPrevUrlTabParam(urlTabParam);
    if (urlTabParam !== null) {
      setTab(resolveSettingsTab(urlTabParam));
    }
  }
  const settingsResource = useResource<{ settings: EditableSettings }>(base + "/settings");
  const scoringAction = useAction();
  const historyAction = useAction();
  const accounts = useResource<{
    meta_sync_days?: number;
    connections: Account[];
    zernio_enabled?: boolean;
    zernio_pending_removal?: boolean;
  }>("/api/meta/connections?workspace_id=" + workspace);
  const connections = accounts.data?.connections ?? [];
  const zernioEnabled = Boolean(accounts.data?.zernio_enabled);
  const latestAccountsDataRef = useRef(accounts.data);
  useEffect(() => {
    latestAccountsDataRef.current = accounts.data;
  }, [accounts.data]);
  const action = useAction();
  const [started, setStarted] = useState<{ id: number; name: string; baseline: unknown } | null>(null);
  if (started && syncBannerStale({ started, data: accounts.data })) setStarted(null);
  const [editing, edit] = useState<Account | null>(null);
  const [adding, setAdding] = useState(false);
  const [formMode, setFormMode] = useState<MetaConnectionMode>("csv_only");
  const [selectedCsvConnectionId, setSelectedCsvConnectionId] = useState("");
  const [pendingPick, setPendingPick] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [returnBanner, setReturnBanner] = useState<{
    kind: "error" | "wrong_workspace";
    message: string;
    canReconnect: boolean;
  } | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<Account | null>(null);
  const [localPendingRemoval, setLocalPendingRemoval] = useState(false);
  const [pendingRemovalClearedForData, setPendingRemovalClearedForData] = useState<unknown>(null);
  const [pendingRemovalError, setPendingRemovalError] = useState<string | null>(null);
  const [zernioBusy, setZernioBusy] = useState(false);
  const [zernioError, setZernioError] = useState<string | null>(null);
  const zernioBusyRef = useRef(false);
  const zernioRequestRef = useRef<ActiveRequest | null>(null);
  const tokenInput = useRef<HTMLInputElement>(null);

  const editingMode = editing ? connectionModeOf(editing) : null;
  const editingProvider = editing ? connectionProviderOf(editing) : null;
  const activeMode: MetaConnectionMode = editingMode === "api" ? "api" : formMode;
  const canChooseMode = !editing || editingMode === "csv_only";

  const searchKey = searchParams.toString();
  const [handledSearch, setHandledSearch] = useState<string | null>(null);
  if (handledSearch !== searchKey) {
    setHandledSearch(searchKey);
    const intent = parseZernioReturnParams(searchParams, workspace);
    if (intent.selectIntegrations) setTab("accounts");
    if (intent.kind === "pick") {
      setPendingPick(true);
    } else if (intent.kind === "wrong_workspace") {
      setPendingPick(false);
      setReturnBanner({ kind: "wrong_workspace", message: intent.message, canReconnect: false });
    } else if (intent.kind === "error") {
      setPendingPick(false);
      setReturnBanner({ kind: "error", message: intent.message, canReconnect: intent.canReconnect });
    }
  }

  if (pendingPick && accounts.data !== undefined) {
    setPendingPick(false);
    if (accounts.data.zernio_enabled) {
      setReturnBanner(null);
      setPickerOpen(true);
    }
  }

  const showPendingRemoval =
    localPendingRemoval ||
    (Boolean(accounts.data?.zernio_pending_removal) &&
      accounts.data !== pendingRemovalClearedForData);

  useEffect(() => {
    if (hasZernioReturnParams(searchParams) && typeof window !== "undefined") {
      window.history.replaceState(
        window.history.state,
        "",
        stripZernioQueryParams(window.location.href),
      );
    }
  }, [searchParams]);

  useEffect(() => {
    return () => {
      zernioRequestRef.current?.abort();
      zernioRequestRef.current = null;
      zernioBusyRef.current = false;
    };
  }, []);

  useEffect(() => {
    const input = tokenInput.current;
    return () => {
      if (input) input.value = "";
    };
  }, [editing, adding, activeMode]);

  const syncing = connections.some(
    (a) => connectionCapabilitiesOf(a).sync && a.status === "syncing",
  );
  const { reload } = accounts;
  useEffect(() => {
    if (!syncing) return;
    const timer = setInterval(reload, 10000);
    return () => clearInterval(timer);
  }, [syncing, reload]);

  async function handleStartZernio(reconnect = false) {
    if (zernioBusyRef.current) return;
    zernioBusyRef.current = true;
    setZernioBusy(true);
    setZernioError(null);
    action.clear();
    const req = beginRequest();
    zernioRequestRef.current = req;
    try {
      const { url } = await startZernioConnect({ workspaceId: workspace, reconnect, signal: req.signal });
      if (req.signal.aborted) return;
      req.finish();
      window.location.assign(url);
    } catch (error) {
      if (req.signal.aborted) return;
      setZernioError(
        error instanceof ApiError
          ? error.message
          : "Could not complete the request. Check your connection and try again.",
      );
      zernioBusyRef.current = false;
      setZernioBusy(false);
    } finally {
      req.finish();
      if (zernioRequestRef.current === req) zernioRequestRef.current = null;
    }
  }

  function handleZernioConnected(connection: ZernioConnectedAccount) {
    setPickerOpen(false);
    setReturnBanner(null);
    setZernioError(null);
    setLocalPendingRemoval(false);
    setPendingRemovalError(null);
    void action.run(async () => {
      try {
        await startConnectedAccountSync({ connection, workspaceId: workspace });
        trackEvent({ event: "meta_sync_started", role, route: pathname, source: "page" });
        setStarted({
          id: connection.id,
          name: connection.display_name ?? connection.ad_account_id,
          baseline: latestAccountsDataRef.current,
        });
        reload();
      } catch (error) {
        reload();
        throw error;
      }
    }, "Starting sync…");
  }

  function handleDisconnected(
    result: { connection: ZernioConnectedAccount; zernio_access_removed: boolean | null },
  ) {
    setDisconnectTarget(null);
    setZernioError(null);
    reload();
    if (result.zernio_access_removed === false) {
      setLocalPendingRemoval(true);
      setPendingRemovalClearedForData(null);
      setPendingRemovalError(null);
      action.clear();
      return;
    }
    setLocalPendingRemoval(false);
    setPendingRemovalError(null);
    const msg = disconnectSuccessMessage(result.zernio_access_removed);
    if (msg) {
      void action.run(async () => msg, "Updating…");
    }
  }

  async function handleFinishRemovingAccess() {
    if (zernioBusyRef.current) return;
    zernioBusyRef.current = true;
    setZernioBusy(true);
    setZernioError(null);
    setPendingRemovalError(null);
    const req = beginRequest();
    zernioRequestRef.current = req;
    try {
      const result = await removeZernioAccess({ workspaceId: workspace, signal: req.signal });
      if (req.signal.aborted) return;
      req.finish();
      if (result.zernio_access_removed) {
        setLocalPendingRemoval(false);
        setPendingRemovalClearedForData(latestAccountsDataRef.current);
        setPendingRemovalError(null);
        reload();
        void action.run(async () => PENDING_REMOVAL_SUCCESS, "Updating…");
      } else {
        setLocalPendingRemoval(true);
        setPendingRemovalClearedForData(null);
        setPendingRemovalError(PENDING_REMOVAL_RETRY_FAILED);
      }
    } catch (error) {
      if (req.signal.aborted) return;
      setPendingRemovalError(
        error instanceof ApiError
          ? error.message
          : "Could not complete the request. Check your connection and try again.",
      );
    } finally {
      req.finish();
      if (zernioRequestRef.current === req) zernioRequestRef.current = null;
      zernioBusyRef.current = false;
      setZernioBusy(false);
    }
  }

  const showForm =
    adding ||
    editing !== null ||
    (accounts.data !== undefined && connections.length === 0 && !zernioEnabled);
  const showConnectEmpty =
    accounts.data !== undefined && connections.length === 0 && zernioEnabled && !showForm;
  const anyBusy = action.busy || zernioBusy || historyAction.busy || scoringAction.busy;

  const tabs: SectionTabItem<SettingsTab>[] = [
    {
      id: "accounts",
      label: "Meta accounts",
      count: accounts.data ? connections.length : undefined,
    },
    { id: "csv", label: "CSV import" },
    { id: "scoring", label: "Workspace scoring" },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <SectionTabs
        label="Data and settings sections"
        items={tabs}
        value={tab}
        onChange={setTab}
        idPrefix="settings"
      />

      <div
        id="settings-panel-accounts"
        role="tabpanel"
        aria-labelledby="settings-tab-accounts"
        hidden={tab !== "accounts"}
        className="flex min-w-0 flex-col gap-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold tracking-tight">Meta ad accounts</h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {zernioEnabled
                ? "Connect your Meta ad account to sync ads automatically, or import CSV exports."
                : "Connect a Meta ad account for automatic sync, or add a CSV-only account."}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={reload}
              disabled={anyBusy}
              className="text-muted-foreground hover:text-foreground"
            >
              <RefreshCw aria-hidden size={14} />
              Refresh
            </Button>
            {!showForm && !showConnectEmpty && (
              zernioEnabled ? (
                <Button
                  size="sm"
                  disabled={anyBusy}
                  onClick={() => void handleStartZernio(false)}
                >
                  <Link2 aria-hidden size={14} />
                  {zernioBusy ? "Opening Meta…" : "Connect Meta account"}
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={anyBusy}
                  onClick={() => {
                    action.clear();
                    edit(null);
                    setFormMode("api");
                    setAdding(true);
                  }}
                >
                  <Plus aria-hidden size={15} />
                  Connect account
                </Button>
              )
            )}
          </div>
        </div>

        {accounts.data?.meta_sync_days !== undefined && (
          <form
            method="post"
            className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4"
            onSubmit={(event) => {
              event.preventDefault();
              const days = Number(new FormData(event.currentTarget).get("meta_sync_days"));
              if (!validSyncDays(days)) return;
              void historyAction.run(async () => {
                if (days === accounts.data?.meta_sync_days) return "No changes to save.";
                await api(base + "/settings", "PATCH", { meta_sync_days: days });
                reload();
                settingsResource.reload();
                return "History saved. Use the sync button on an account to fetch missing days.";
              });
            }}
          >
            <div className="min-w-0 flex-1 basis-64">
              <SyncWindow
                key={accounts.data.meta_sync_days}
                initialDays={accounts.data.meta_sync_days}
                disabled={anyBusy}
                onChange={historyAction.clear}
              />
            </div>
            <Button size="sm" type="submit" disabled={anyBusy}>Save history</Button>
            {historyAction.notice}
          </form>
        )}

        {returnBanner && (
          <div
            role={returnBanner.kind === "error" ? "alert" : "status"}
            className={cn(
              "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm",
              returnBanner.kind === "error"
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : "border-border bg-card text-foreground",
            )}
          >
            <p className="min-w-0 flex-1 wrap-anywhere">{returnBanner.message}</p>
            <div className="flex flex-wrap items-center gap-2">
              {returnBanner.canReconnect && (
                <Button
                  type="button"
                  size="sm"
                  disabled={anyBusy}
                  onClick={() => void handleStartZernio(true)}
                >
                  {zernioBusy ? "Opening Meta…" : "Reconnect"}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setReturnBanner(null)}
              >
                Dismiss
              </Button>
            </div>
          </div>
        )}

        {showPendingRemoval && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-950 dark:text-amber-200"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <p className="wrap-anywhere">{PENDING_REMOVAL_MESSAGE}</p>
              {pendingRemovalError && (
                <p className="text-xs text-destructive wrap-anywhere">{pendingRemovalError}</p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={anyBusy}
                onClick={() => void handleFinishRemovingAccess()}
              >
                {zernioBusy ? "Removing…" : "Finish removing Facebook access"}
              </Button>
            </div>
          </div>
        )}

        {zernioError && (
          <p role="alert" className="text-sm text-destructive wrap-anywhere">
            {zernioError}
          </p>
        )}

        {showConnectEmpty && (
          <section className="flex flex-col gap-5 rounded-xl border border-border bg-card p-6 sm:p-7">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex min-w-0 items-start gap-3.5">
                <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-border bg-muted/40 text-foreground">
                  <Link2 aria-hidden size={18} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold">Connect a Meta ad account</h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Sign in with Facebook (read-only) to pick your ad account and sync performance automatically.
                  </p>
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                disabled={anyBusy}
                onClick={() => void handleStartZernio(false)}
              >
                <Link2 aria-hidden size={14} />
                {zernioBusy ? "Opening Meta…" : "Connect Meta account"}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/70 pt-3.5 text-xs text-muted-foreground">
              <span>Other ways to add data:</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={anyBusy}
                className="h-7 px-2 text-xs text-foreground"
                onClick={() => {
                  action.clear();
                  setZernioError(null);
                  edit(null);
                  setFormMode("csv_only");
                  setAdding(true);
                }}
              >
                Add CSV-only account
              </Button>
              <span aria-hidden>·</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={anyBusy}
                className="h-7 px-2 text-xs text-foreground"
                onClick={() => {
                  action.clear();
                  setZernioError(null);
                  edit(null);
                  setFormMode("api");
                  setAdding(true);
                }}
              >
                Paste a manual token instead
              </Button>
            </div>
          </section>
        )}

        {showForm && (
          <Panel
            title={
              editing
                ? "Edit " + editing.ad_account_id
                : activeMode === "csv_only"
                  ? "Add CSV-only Meta ad account"
                  : "Connect Meta ad account"
            }
            hint={
              editingProvider === "zernio"
                ? "Update the display name or currency, or paste an access token to switch from Connect Meta to a manual token."
                : editingMode === "api"
                  ? "Leave replacement token blank to keep the existing encrypted token."
                  : activeMode === "csv_only"
                    ? "Pilot mode without a Meta access token. Data updates only when you upload an Ads Manager CSV, and ads are linked manually in Assign."
                    : editingMode === "csv_only"
                      ? "Adding an access token upgrades this account to Meta API sync while keeping its imported history. Tokens are stored encrypted and never displayed again."
                      : "Tokens are stored encrypted and never displayed again."
            }
          >
            <form
              method="post"
              key={editing?.id ?? "new"}
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const body = connectionBody(new FormData(form), workspace, activeMode);
                const input = form.elements.namedItem("access_token");
                if (input instanceof HTMLInputElement) input.value = "";
                const wasCsvOnly = editingMode === "csv_only";
                void action.run(async () => {
                  const saved = await api<{
                    connection?: { id?: number };
                    zernio_access_removed?: boolean | null;
                  }>("/api/meta/connections", "POST", body);
                  if (saved?.zernio_access_removed === false) {
                    setLocalPendingRemoval(true);
                    setPendingRemovalClearedForData(null);
                    setPendingRemovalError(null);
                  }
                  if (activeMode === "csv_only" && typeof saved?.connection?.id === "number") {
                    setSelectedCsvConnectionId(String(saved.connection.id));
                  }
                  form.reset();
                  edit(null);
                  setAdding(false);
                  reload();
                  if (activeMode === "csv_only") {
                    return editing
                      ? "CSV-only account updated."
                      : "CSV-only account saved. Upload an Ads Manager export in the CSV import tab.";
                  }
                  return wasCsvOnly
                    ? "Meta API token saved. Automatic sync and connection testing are now enabled."
                    : "Connection saved.";
                });
              }}
            >
              {canChooseMode && (
                <fieldset className="mb-4" disabled={action.busy}>
                  <legend className="mb-2 text-xs font-medium text-muted-foreground">
                    Connection mode
                  </legend>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label
                      className={cn(
                        "flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm transition-colors",
                        activeMode === "csv_only"
                          ? "border-primary bg-primary/5"
                          : "border-border bg-background hover:bg-muted/30",
                      )}
                    >
                      <input
                        type="radio"
                        name="connection_mode"
                        value="csv_only"
                        checked={activeMode === "csv_only"}
                        onChange={() => {
                          if (tokenInput.current) tokenInput.current.value = "";
                          action.clear();
                          setFormMode("csv_only");
                        }}
                        className="mt-0.5 accent-primary"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium">
                          {editingMode === "csv_only" ? "Keep CSV-only (no token)" : "CSV-only (Pilot · No token)"}
                        </span>
                        <span className="mt-0.5 block text-xs text-muted-foreground">
                          Import Ads Manager CSV exports manually. No automatic sync or Meta API calls.
                        </span>
                      </span>
                    </label>
                    <label
                      className={cn(
                        "flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm transition-colors",
                        activeMode === "api"
                          ? "border-primary bg-primary/5"
                          : "border-border bg-background hover:bg-muted/30",
                      )}
                    >
                      <input
                        type="radio"
                        name="connection_mode"
                        value="api"
                        checked={activeMode === "api"}
                        onChange={() => {
                          action.clear();
                          setFormMode("api");
                        }}
                        className="mt-0.5 accent-primary"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium">
                          {editingMode === "csv_only" ? "Upgrade to Meta API (add token)" : "Meta API (Own brand)"}
                        </span>
                        <span className="mt-0.5 block text-xs text-muted-foreground">
                          Connect an <code className="text-[11px]">ads_read</code> token for Test, Sync now,
                          and ad set auto-classification.
                        </span>
                      </span>
                    </label>
                  </div>
                </fieldset>
              )}

              <fieldset className={grid} disabled={action.busy}>
                <Control
                  label="Ad account ID"
                  name="ad_account_id"
                  required
                  readOnly={!!editing}
                  defaultValue={editing?.ad_account_id}
                  placeholder="act_123456"
                  pattern="(act_)?[0-9]{1,30}"
                />
                <Control
                  label="Display name (optional)"
                  name="display_name"
                  maxLength={120}
                  placeholder="Brand pilot"
                  defaultValue={editing?.display_name ?? ""}
                />
                <Control
                  label="Currency (optional)"
                  name="currency"
                  pattern="[A-Za-z]{3}"
                  placeholder="INR"
                  defaultValue={editing?.currency ?? ""}
                />
                {activeMode === "api" && (
                  <Control
                    label={
                      editingMode === "api" ? "Replacement token (optional)" : "Access token"
                    }
                    ref={tokenInput}
                    name="access_token"
                    type="password"
                    minLength={20}
                    maxLength={4096}
                    required={editingMode !== "api"}
                    autoComplete="off"
                  />
                )}
                <div className="col-span-full flex flex-wrap gap-2">
                  <Button type="submit" size="sm">
                    {activeMode === "csv_only"
                      ? editing
                        ? "Save CSV-only account"
                        : "Add CSV-only account"
                      : editingMode === "csv_only"
                        ? "Save & enable Meta API"
                        : "Save connection"}
                  </Button>
                  {(editing || connections.length > 0 || zernioEnabled) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        edit(null);
                        setAdding(false);
                        action.clear();
                      }}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              </fieldset>
            </form>
          </Panel>
        )}

        {action.notice}
        {started && (
          <p role="status" className="min-w-0 text-sm text-primary wrap-anywhere">
            Sync started for {started.name}.
          </p>
        )}
        {accounts.notice}

        {connections.length > 0 && (
          <div className="flex flex-col gap-3">
            <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card">
              {connections.map((a) => {
                const provider = connectionProviderOf(a);
                const mode = connectionModeOf(a);
                const caps = connectionCapabilitiesOf(a);
                const isCsvOnly = mode === "csv_only";
                const coverage = isCsvOnly ? null : syncCoverage(accounts.data?.meta_sync_days, a);
                const canDisconnect = provider === "zernio" || provider === "meta_token";
                return (
                  <li
                    key={a.id}
                    className="flex flex-col gap-3 px-4 py-4 text-sm sm:px-5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 basis-64 items-start gap-3">
                        <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg border border-border/80 bg-muted/35 text-muted-foreground">
                          {isCsvOnly ? (
                            <FileSpreadsheet aria-hidden size={16} />
                          ) : (
                            <Link2 aria-hidden size={16} />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                            <strong className="font-medium text-foreground wrap-anywhere">
                              {a.display_name ?? a.ad_account_id}
                            </strong>
                            <span
                              className={cn(
                                "inline-flex items-center gap-1.5 text-xs font-medium",
                                isCsvOnly ? "text-muted-foreground" : accountStatusTextTone(a.status),
                              )}
                            >
                              <span
                                aria-hidden
                                className={cn(
                                  "size-1.5 rounded-full",
                                  isCsvOnly ? "bg-muted-foreground/50" : accountStatusDot(a.status),
                                )}
                              />
                              {isCsvOnly ? "CSV-only" : accountStatusLabel(a.status)}
                            </span>
                          </div>
                          <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere">
                            {a.display_name && a.ad_account_id + " · "}
                            {a.currency ?? "No currency"} · {connectionSourceLabel(a)} ·{" "}
                            {syncSummary({ ...a, mode })}
                          </p>
                          {coverage && (
                            <p className="mt-1 text-xs text-muted-foreground">{coverage.text}</p>
                          )}
                          {!isCsvOnly && (
                            <>
                              {a.last_sync_error && (
                                <p
                                  className={cn(
                                    "mt-1.5 text-xs wrap-anywhere",
                                    a.status === "error" ? "text-destructive" : "text-amber-800 dark:text-amber-300",
                                  )}
                                >
                                  {a.last_sync_error}
                                </p>
                              )}
                              {caps.sync &&
                                [pauseNote(a), hydrationNote(a)].map(
                                  (note) =>
                                    note && (
                                      <p key={note} className="mt-1 text-xs text-muted-foreground wrap-anywhere">
                                        {note}
                                      </p>
                                    ),
                                )}
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                        {caps.test && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={anyBusy}
                            className="text-muted-foreground hover:text-foreground"
                            onClick={() =>
                              void action.run(async () => {
                                const result = await api<{ sample_rows: number }>(
                                  "/api/meta/connections/test",
                                  "POST",
                                  metaConnectionTestPayload(a.id, workspace),
                                );
                                reload();
                                return (
                                  a.ad_account_id + " connected. Sample rows returned: " + result.sample_rows
                                );
                              }, "Testing connection…")
                            }
                          >
                            Test
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={anyBusy}
                          className="text-muted-foreground hover:text-foreground"
                          onClick={() => {
                            action.clear();
                            setZernioError(null);
                            setAdding(false);
                            setFormMode(mode);
                            edit(a);
                          }}
                        >
                          Edit
                        </Button>
                        {canDisconnect && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={anyBusy}
                            className="text-muted-foreground hover:text-destructive"
                            onClick={() => {
                              action.clear();
                              setZernioError(null);
                              setDisconnectTarget(a);
                            }}
                          >
                            Disconnect
                          </Button>
                        )}
                        {caps.csv_import && !caps.sync && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={anyBusy}
                            onClick={() => {
                              action.clear();
                              setSelectedCsvConnectionId(String(a.id));
                              setTab("csv");
                            }}
                          >
                            Import CSV
                          </Button>
                        )}
                        {caps.sync && (
                          <Button
                            size="sm"
                            disabled={anyBusy || a.status === "syncing"}
                            onClick={() =>
                              void action.run(async () => {
                                await api("/api/meta/sync", "POST", metaSyncPayload(a.id, workspace));
                                trackEvent({ event: "meta_sync_started", role, route: pathname, source: "page" });
                                setStarted({ id: a.id, name: a.ad_account_id, baseline: latestAccountsDataRef.current });
                                reload();
                              }, "Starting sync…")
                            }
                          >
                            {coverage?.continueSync ? "Continue sync" : "Sync now"}
                          </Button>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>

            {!showForm && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
                <span>Need a CSV-only account or manual token?</span>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={anyBusy}
                    className="h-7 px-2 text-xs text-foreground"
                    onClick={() => {
                      action.clear();
                      setZernioError(null);
                      edit(null);
                      setFormMode("csv_only");
                      setAdding(true);
                    }}
                  >
                    <Upload aria-hidden size={13} />
                    Add CSV-only account
                  </Button>
                  {zernioEnabled && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={anyBusy}
                      className="h-7 px-2 text-xs text-foreground"
                      onClick={() => {
                        action.clear();
                        setZernioError(null);
                        edit(null);
                        setFormMode("api");
                        setAdding(true);
                      }}
                    >
                      <Plus aria-hidden size={13} />
                      Manual token
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <ZernioAccountPickerModal
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        workspaceId={workspace}
        onConnected={handleZernioConnected}
      />

      <DisconnectConnectionModal
        connection={disconnectTarget}
        workspaceId={workspace}
        onClose={() => setDisconnectTarget(null)}
        onDisconnected={handleDisconnected}
      />

      <div
        id="settings-panel-csv"
        role="tabpanel"
        aria-labelledby="settings-tab-csv"
        hidden={tab !== "csv"}
      >
        <Import
          workspace={workspace}
          role={role}
          connections={connections}
          selectedConnectionId={selectedCsvConnectionId}
          onSelectConnectionId={setSelectedCsvConnectionId}
          onAddCsvOnly={() => {
            action.clear();
            edit(null);
            setFormMode("csv_only");
            setAdding(true);
            setTab("accounts");
          }}
          done={() => {
            reload();
            router.refresh();
          }}
        />
      </div>

      <div
        id="settings-panel-scoring"
        role="tabpanel"
        aria-labelledby="settings-tab-scoring"
        hidden={tab !== "scoring"}
      >
        <Settings
          base={base}
          resource={settingsResource}
          action={scoringAction}
          busy={anyBusy}
          reloadAccounts={reload}
        />
      </div>
    </div>
  );
}

function Import({
  workspace,
  role,
  connections,
  selectedConnectionId,
  onSelectConnectionId,
  onAddCsvOnly,
  done,
}: {
  workspace: number;
  role?: WorkspaceRole;
  connections: Account[];
  selectedConnectionId: string;
  onSelectConnectionId: (id: string) => void;
  onAddCsvOnly: () => void;
  done: () => void;
}) {
  const pathname = usePathname();
  const action = useAction();
  const [summary, setSummary] = useState<Summary>();
  const [fileError, setFileError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const importableConnections = connections.filter((a) => connectionCapabilitiesOf(a).csv_import);
  const validSelection = importableConnections.some((a) => String(a.id) === selectedConnectionId)
    ? selectedConnectionId
    : "";
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div>
        <h2 className="text-base font-semibold tracking-tight">CSV import</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Upload an Ads Manager daily export (Ads level with campaign, ad set, and ad IDs, max 9 MB).
        </p>
      </div>

      <section className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-card p-5 sm:p-6">
        {!importableConnections.length ? (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-muted/15 px-4 py-8 text-center text-sm text-muted-foreground">
            <p>Add a CSV-only account or connect a Meta account first.</p>
            <Button type="button" size="sm" variant="outline" onClick={onAddCsvOnly}>
              <Upload aria-hidden size={14} />
              Add CSV-only account
            </Button>
          </div>
        ) : (
          <form
            method="post"
            className="flex flex-col gap-5"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const data = new FormData(form);
              const rawFile = data.get("file");
              const sizeError = csvFileError(rawFile instanceof File ? rawFile : null);
              if (sizeError !== null) {
                setSummary(undefined);
                setFileError(sizeError);
                return;
              }
              setFileError(null);
              setSummary(undefined);
              void action.run(async () => {
                const imported = await api<Summary>("/api/meta/import-csv", "POST", data);
                trackEvent({ event: "csv_imported", role, route: pathname, source: "page" });
                setSummary(imported);
                setSelectedFile(null);
                form.reset();
                done();
              }, "Uploading and importing ad data…");
            }}
          >
            <input type="hidden" name="workspace_id" value={workspace} />
            <fieldset disabled={action.busy} className="flex flex-col gap-5">
              <div className="flex flex-col gap-1.5">
                <Control label="Destination account">
                  <NativeSelect
                    name="connection_id"
                    wrapperClassName="w-full"
                    className={selectClass}
                    required
                    value={validSelection}
                    onChange={(e) => onSelectConnectionId(e.target.value)}
                  >
                    <option value="" disabled>
                      Select account
                    </option>
                    {importableConnections.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.ad_account_id}
                        {a.display_name ? ` · ${a.display_name}` : ""}
                        {connectionModeOf(a) === "csv_only" ? " (CSV-only)" : ""}
                      </option>
                    ))}
                  </NativeSelect>
                </Control>
                <p className="text-xs text-muted-foreground">
                  Double-check the account before importing — imported rows stay in this account.
                </p>
              </div>

              <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-6 text-center transition-colors hover:bg-muted/35 focus-within:ring-2 focus-within:ring-ring">
                <span className="grid size-9 place-items-center rounded-lg border border-border bg-card text-muted-foreground">
                  <Upload aria-hidden size={16} />
                </span>
                <span className="text-sm font-medium text-foreground wrap-anywhere">
                  {selectedFile ?? "Choose Ads Manager CSV file"}
                </span>
                <span className="text-xs text-muted-foreground">
                  Daily Ads-level export · .csv · max 9 MB
                </span>
                <input
                  type="file"
                  name="file"
                  accept=".csv,text/csv"
                  required
                  aria-label="Ads Manager export"
                  className="sr-only"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    setSelectedFile(file ? file.name : null);
                    setFileError(csvFileError(file));
                  }}
                />
              </label>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-4">
                <p className="text-xs text-muted-foreground">
                  After importing, link new ads to editors in{" "}
                  <Link href="/assign" className="font-medium text-primary underline-offset-4 hover:underline">
                    Assign
                  </Link>
                  .
                </p>
                <Button type="submit" size="sm">
                  Import CSV
                </Button>
              </div>
            </fieldset>
          </form>
        )}
        {fileError && (
          <p role="alert" className="text-sm text-destructive wrap-anywhere">
            {fileError}
          </p>
        )}
        {action.busy && <progress aria-label="Import in progress" className="w-full" />}
        {action.notice}
        {summary && (
          <div role="status" className="rounded-xl border border-border bg-muted/20 p-4 text-sm">
            <strong>
              {summary.rows_upserted} rows imported · {summary.skipped_rows} skipped
            </strong>
            <p className="mt-1 text-muted-foreground">
              {summary.date_from} – {summary.date_to} · {summary.campaigns} campaigns · {summary.ad_sets} ad
              sets · {summary.ads} ads
            </p>
            {!!summary.warnings.length && (
              <details className="mt-2">
                <summary className="cursor-pointer font-medium">{summary.warnings.length} warnings</summary>
                <div className="mt-1 space-y-1 text-xs text-muted-foreground">
                  {summary.warnings.map((w, i) => (
                    <p key={i}>{w}</p>
                  ))}
                </div>
              </details>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

const advancedGroupDescriptions: Record<string, string> = {
  "Creative weights": "Must total 1 (e.g. 0.25 = 25%).",
  "Operations weights": "Must total 1 (e.g. 0.25 = 25%).",
  "Overall weights": "Must total 1 (Creative + Operations + Output Volume).",
  "Output volume": "Leave blank to turn off volume scoring unless an editor has their own target.",
};

const coreCreativeTargets = {
  target_hook_rate_pct: "Hook rate (%)",
  target_hold_rate_pct: "Hold rate (%)",
  target_outbound_ctr_pct: "Outbound CTR (%)",
  target_win_rate_pct: "Win rate (%)",
} satisfies Partial<Record<keyof EditableSettings, string>>;

const advancedGroups = {
  "Operations targets": {
    target_avg_revisions: "Average revisions",
    target_response_hours: "Response (hours)",
    target_creation_hours: "Creation (hours)",
    target_revision_hours: "Revision (hours)",
  },
  "Matrix and tiers": {
    matrix_split_score: "Matrix split",
    tier_strong_score: "Strong threshold",
    tier_excellent_score: "Excellent threshold",
  },
  "Creative weights": {
    w_creative_roas: "ROAS",
    w_creative_win_rate: "Win rate",
    w_creative_hook_rate: "Hook rate",
    w_creative_hold_rate: "Hold rate",
    w_creative_outbound_ctr: "Outbound CTR",
  },
  "Operations weights": {
    w_ops_creation_time: "Creation time",
    w_ops_revisions: "Revisions",
    w_ops_revision_time: "Revision time",
    w_ops_response_time: "Response time",
  },
  "Overall weights": {
    creative_weight: "Creative",
    operations_weight: "Operations",
    volume_weight: "Output volume",
  },
  "Output volume": { target_weekly_approved_videos: "Approved videos per week (optional)" },
} satisfies Record<string, Partial<Record<keyof EditableSettings, string>>>;

const sampleMinimumLabels: Record<
  "min_impressions_hook" | "min_3s_views_hold" | "min_qualified_videos_for_tier",
  string
> = {
  min_impressions_hook: "Minimum hook impressions",
  min_3s_views_hold: "Minimum 3s views for hold",
  min_qualified_videos_for_tier: "Minimum qualified videos for tier",
};

const EDITOR_SPEND_CURRENCIES = ["USD", "INR", "EUR", "GBP", "AUD", "CAD"] as const;

function ScoringForm({
  settings,
  busy,
  notice,
  onSubmit,
}: {
  settings: EditableSettings;
  busy: boolean;
  notice: React.ReactNode;
  onSubmit: (formData: FormData) => void;
}) {
  const [rule, setRule] = useState(settings.win_rule);
  const [spendCurrency, setSpendCurrency] = useState(settings.editor_spend_currency ?? "");
  const currencyOptions =
    spendCurrency && !EDITOR_SPEND_CURRENCIES.includes(spendCurrency as (typeof EDITOR_SPEND_CURRENCIES)[number])
      ? [spendCurrency, ...EDITOR_SPEND_CURRENCIES]
      : [...EDITOR_SPEND_CURRENCIES];
  return (
    <form
      method="post"
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(new FormData(event.currentTarget));
      }}
    >
      <div className="divide-y divide-border/70 rounded-xl border border-border bg-card">
        <fieldset disabled={busy} className="min-w-0 p-5 sm:p-6">
          <legend className="text-sm font-semibold">Win rule</legend>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Decide what counts as a winning ad across Overview and Leaderboard.
          </p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Control label="Win rule">
              <NativeSelect
                wrapperClassName="w-full"
                className={selectClass}
                name="win_rule"
                value={rule}
                onChange={(e) => setRule(e.target.value as EditableSettings["win_rule"])}
              >
                <option value="roas">Meet target ROAS</option>
                <option value="cpa">At or below target CPA</option>
                <option value="min_purchases">Reach minimum purchases</option>
              </NativeSelect>
            </Control>
            <Control label="Count wins by">
              <NativeSelect
                wrapperClassName="w-full"
                className={selectClass}
                name="win_unit_mode"
                defaultValue={settings.win_unit_mode}
              >
                <option value="unique_video_id">Unique video</option>
                <option value="ad_id">Individual ad</option>
              </NativeSelect>
            </Control>
            <Control
              label="Minimum spend to qualify"
              name="min_spend_qualified"
              type="number"
              required
              min={0}
              step="0.0001"
              defaultValue={settings.min_spend_qualified}
            />
            <Control
              label="Break-even ROAS"
              name="breakeven_roas"
              type="number"
              required
              min={0}
              step="any"
              defaultValue={settings.breakeven_roas}
            />
            <Control
              label="Target ROAS"
              name="target_roas"
              type="number"
              required
              min={0}
              step="any"
              defaultValue={settings.target_roas}
            />
            {rule === "cpa" && (
              <Control
                label="Target CPA"
                name="target_cpa"
                type="number"
                required
                min="0.0001"
                step="0.0001"
                defaultValue={settings.target_cpa ?? ""}
              />
            )}
            {rule === "min_purchases" && (
              <Control
                label="Purchases to win"
                name="min_purchases_for_win"
                type="number"
                required
                min={1}
                max={2147483647}
                step={1}
                defaultValue={settings.min_purchases_for_win ?? ""}
              />
            )}
          </div>
        </fieldset>

        <fieldset disabled={busy} className="min-w-0 p-5 sm:p-6">
          <legend className="text-sm font-semibold">Creative targets</legend>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Benchmarks used to score Hook, Hold, CTR, and Win rate out of 100.
          </p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            {Object.entries(coreCreativeTargets).map(([key, label]) => (
              <Control
                key={key}
                type="number"
                label={label}
                name={key}
                step="any"
                min={0}
                required
                defaultValue={settings[key as keyof EditableSettings] ?? ""}
              />
            ))}
          </div>
        </fieldset>

        <fieldset disabled={busy} className="min-w-0 p-5 sm:p-6">
          <legend className="text-sm font-semibold">Team &amp; editor spend</legend>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Private to Owners and Admins. Used for the 30-day Cost per Winning Ad card on Overview.
          </p>
          <div className="mt-4 grid gap-4 sm:grid-cols-3">
            <Control
              label="Editors (optional)"
              name="editor_count_estimate"
              type="number"
              min={0}
              max={10000}
              step={1}
              placeholder="e.g. 4"
              defaultValue={settings.editor_count_estimate ?? ""}
            />
            <Control
              label="Monthly editor spend (optional)"
              name="monthly_editor_spend"
              type="number"
              min={0}
              step="0.01"
              placeholder="e.g. 6000"
              defaultValue={settings.monthly_editor_spend ?? ""}
            />
            <Control label="Spend currency">
              <NativeSelect
                wrapperClassName="w-full"
                className={selectClass}
                name="editor_spend_currency"
                value={spendCurrency}
                onChange={(event) => setSpendCurrency(event.target.value)}
              >
                <option value="">Not set</option>
                {currencyOptions.map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </NativeSelect>
            </Control>
          </div>
        </fieldset>
      </div>

      <details className="group rounded-xl border border-border bg-card">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4 outline-none transition-colors hover:bg-muted/25 focus-visible:rounded-xl focus-visible:ring-2 focus-visible:ring-ring sm:px-6 [&::-webkit-details-marker]:hidden">
          <div className="min-w-0">
            <span className="block text-sm font-semibold">Advanced scoring &amp; weights</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              Weights, operations targets, tiers, and minimum sample thresholds
            </span>
          </div>
          <ChevronDown
            aria-hidden
            size={16}
            className="shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-180"
          />
        </summary>
        <div className="divide-y divide-border/70 border-t border-border/70">
          <fieldset disabled={busy} className="min-w-0 p-5 sm:p-6">
            <legend className="text-sm font-semibold">Qualification minimums &amp; optional targets</legend>
            <div className={cn(grid, "mt-4")}>
              {rule !== "cpa" && (
                <Control
                  label="Target CPA (optional)"
                  name="target_cpa"
                  type="number"
                  min="0.0001"
                  step="0.0001"
                  defaultValue={settings.target_cpa ?? ""}
                />
              )}
              {rule !== "min_purchases" && (
                <Control
                  label="Purchases to win (optional)"
                  name="min_purchases_for_win"
                  type="number"
                  min={1}
                  max={2147483647}
                  step={1}
                  defaultValue={settings.min_purchases_for_win ?? ""}
                />
              )}
              {(["min_impressions_hook", "min_3s_views_hold", "min_qualified_videos_for_tier"] as const).map(
                (key) => (
                  <Control
                    key={key}
                    name={key}
                    label={sampleMinimumLabels[key]}
                    type="number"
                    min={0}
                    max={2147483647}
                    step={1}
                    required
                    defaultValue={settings[key]}
                  />
                ),
              )}
            </div>
          </fieldset>
          {Object.entries(advancedGroups).map(([title, fields]) => (
            <fieldset key={title} disabled={busy} className="min-w-0 p-5 sm:p-6">
              <legend className="text-sm font-semibold">{title}</legend>
              {advancedGroupDescriptions[title] && (
                <p className="mt-0.5 text-xs text-muted-foreground">{advancedGroupDescriptions[title]}</p>
              )}
              <div className={cn(grid, "mt-4")}>
                {Object.entries(fields).map(([key, label]) => (
                  <Control
                    key={key}
                    type="number"
                    label={label}
                    name={key}
                    step={key === "target_weekly_approved_videos" ? "0.01" : "any"}
                    min={key === "target_weekly_approved_videos" ? "0.01" : 0}
                    max={title.endsWith("weights") ? 1 : key.endsWith("_score") ? 100 : undefined}
                    required={key !== "target_weekly_approved_videos"}
                    defaultValue={settings[key as keyof EditableSettings] ?? ""}
                  />
                ))}
              </div>
            </fieldset>
          ))}
        </div>
      </details>

      <div className="min-w-0 rounded-xl border border-border bg-card p-5">
        <SyncWindow
          key={settings.meta_sync_days}
          initialDays={settings.meta_sync_days}
          label="Meta data sync"
          disabled={busy}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-5 py-3.5">
        <div className="min-w-0 text-xs text-muted-foreground">
          {notice ?? "Changes apply to future views immediately."}
        </div>
        <Button type="submit" size="sm" disabled={busy}>
          Save scoring settings
        </Button>
      </div>
    </form>
  );
}

function Settings({ base, resource, action, busy, reloadAccounts }: {
  base: string;
  resource: ReturnType<typeof useResource<{ settings: EditableSettings }>>;
  action: ReturnType<typeof useAction>;
  busy: boolean;
  reloadAccounts: () => void;
}) {
  const url = base + "/settings";
  const { data, reload, notice } = resource;
  const settings = data?.settings;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div>
        <h2 className="text-base font-semibold tracking-tight">Workspace scoring</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Set your win rule and creative targets. Fine-tune weights under Advanced when needed.
        </p>
      </div>
      {notice}
      {settings && (
        <ScoringForm
          // Saving history in Meta accounts must preserve unsaved scoring edits.
          key={JSON.stringify({ ...settings, meta_sync_days: undefined, updated_at: undefined, updated_by: undefined })}
          settings={settings}
          busy={busy}
          notice={action.notice}
          onSubmit={(formData) => {
            const patch = settingsPatch(formData, settings);
            void action.run(async () => {
              if (!Object.keys(patch).length) return "No changes to save.";
              await api(url, "PATCH", patch);
              reload();
              if ("meta_sync_days" in patch) reloadAccounts();
              return "Scoring settings saved.";
            });
          }}
        />
      )}
    </div>
  );
}
