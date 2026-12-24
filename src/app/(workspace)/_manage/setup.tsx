"use client";

import { NativeSelect } from "./native-select";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Plus, RefreshCw, Upload } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { trackEvent } from "@/instrumentation-client";
import type { WorkspaceRole } from "@/lib/api/http";
import {
  connectionCapabilities,
  type MetaConnectionCapabilities,
  type MetaConnectionMode,
} from "@/lib/meta/connection-mode";
import { cn } from "@/lib/utils";
import type { EditableSettings } from "@/lib/workspaces/settings";
import { connectionBody, csvFileError, settingsPatch, syncBannerStale } from "./model";
import { SectionTabs, type SectionTabItem } from "./section-tabs";
import { api, Control, grid, Panel, selectClass, useAction, useResource } from "./shared";

type Account = {
  id: number;
  ad_account_id: string;
  display_name: string | null;
  currency: string | null;
  has_token: boolean;
  mode?: MetaConnectionMode;
  capabilities?: MetaConnectionCapabilities;
  status: string;
  last_synced_at: string | null;
  last_sync_error: string | null;
  next_sync_allowed_at?: string | null;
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

export function connectionModeOf(a: Pick<Account, "mode" | "has_token">): MetaConnectionMode {
  return a.mode ?? (a.has_token ? "api" : "csv_only");
}

export function connectionCapabilitiesOf(
  a: Pick<Account, "mode" | "has_token" | "capabilities">,
): MetaConnectionCapabilities {
  return a.capabilities ?? connectionCapabilities(connectionModeOf(a));
}

function accountStatusTone(status: string): string {
  if (status === "syncing") return "bg-sidebar-accent text-sidebar-accent-foreground";
  if (status === "active" || status === "connected" || status === "ok")
    return "bg-emerald-500/12 text-emerald-700";
  if (status === "error" || status === "failed" || status === "invalid")
    return "bg-destructive/12 text-destructive";
  return "bg-muted text-muted-foreground";
}

function accountStatusLabel(status: string): string {
  return status === "never_synced" ? "Not synced yet" : status;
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
  const [tab, setTab] = useState<SettingsTab>("accounts");
  const accounts = useResource<{ connections: Account[] }>(
    "/api/meta/connections?workspace_id=" + workspace,
  );
  const connections = accounts.data?.connections ?? [];
  const action = useAction();
  const [started, setStarted] = useState<{ id: number; name: string; baseline: unknown } | null>(null);
  if (started && syncBannerStale({ started, data: accounts.data })) setStarted(null);
  const [editing, edit] = useState<Account | null>(null);
  const [adding, setAdding] = useState(false);
  const [formMode, setFormMode] = useState<MetaConnectionMode>("csv_only");
  const [selectedCsvConnectionId, setSelectedCsvConnectionId] = useState("");
  const tokenInput = useRef<HTMLInputElement>(null);

  const editingMode = editing ? connectionModeOf(editing) : null;
  const activeMode: MetaConnectionMode = editingMode === "api" ? "api" : formMode;
  const canChooseMode = !editing || editingMode === "csv_only";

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

  const showForm = adding || editing !== null || (accounts.data !== undefined && connections.length === 0);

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
        className="flex min-w-0 flex-col gap-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold">Meta ad accounts</h2>
            <p className="text-sm text-muted-foreground">
              Add a CSV-only account for manual Ads Manager imports (no token needed), or connect an account
              with an <code className="text-xs">ads_read</code> token for automatic sync.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={reload}>
              <RefreshCw aria-hidden size={14} />
              Refresh
            </Button>
            {!showForm && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    action.clear();
                    edit(null);
                    setFormMode("csv_only");
                    setAdding(true);
                  }}
                >
                  <Upload aria-hidden size={14} />
                  Add CSV-only account
                </Button>
                <Button
                  size="sm"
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
              </>
            )}
          </div>
        </div>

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
              editingMode === "api"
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
                  const saved = await api<{ connection?: { id?: number } }>(
                    "/api/meta/connections",
                    "POST",
                    body,
                  );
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
                  {(editing || connections.length > 0) && (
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
          <p role="status" className="text-sm text-primary">
            Sync started for {started.name}.
          </p>
        )}
        {accounts.notice}

        {connections.length > 0 && (
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {connections.map((a) => {
              const mode = connectionModeOf(a);
              const caps = connectionCapabilitiesOf(a);
              const isCsvOnly = mode === "csv_only";
              return (
                <li
                  key={a.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5 text-sm"
                >
                  <div className="min-w-0 grow basis-full sm:basis-72">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="font-medium">{a.display_name ?? a.ad_account_id}</strong>
                      {isCsvOnly ? (
                        <Badge variant="secondary" className="bg-muted font-medium text-muted-foreground">
                          CSV-only
                        </Badge>
                      ) : (
                        <Badge
                          variant="secondary"
                          className={cn("font-medium", accountStatusTone(a.status))}
                        >
                          {accountStatusLabel(a.status)}
                        </Badge>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {a.display_name && a.ad_account_id + " · "}
                      {a.currency ?? "No currency"} · {isCsvOnly ? "No token" : a.has_token ? "Token saved" : "No token"} ·{" "}
                      {syncSummary({ ...a, mode })}
                    </p>
                    {isCsvOnly ? (
                      <p className="mt-1 text-xs text-muted-foreground">
                        No automatic sync. Upload Ads Manager exports in CSV import and link ads manually in
                        Assign.
                      </p>
                    ) : (
                      <>
                        {a.last_sync_error && (
                          <p
                            className={cn(
                              "mt-1 text-xs wrap-anywhere",
                              a.status === "error" ? "text-destructive" : "text-amber-800",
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
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={action.busy}
                      onClick={() => {
                        action.clear();
                        setAdding(false);
                        setFormMode(mode);
                        edit(a);
                      }}
                    >
                      Edit
                    </Button>
                    {caps.csv_import && !caps.sync && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={action.busy}
                        onClick={() => {
                          action.clear();
                          setSelectedCsvConnectionId(String(a.id));
                          setTab("csv");
                        }}
                      >
                        Import CSV
                      </Button>
                    )}
                    {caps.test && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={action.busy}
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
                    {caps.sync && (
                      <Button
                        size="sm"
                        disabled={action.busy || a.status === "syncing"}
                        onClick={() =>
                          void action.run(async () => {
                            await api("/api/meta/sync", "POST", metaSyncPayload(a.id, workspace));
                            trackEvent({ event: "meta_sync_started", role, route: pathname, source: "page" });
                            setStarted({ id: a.id, name: a.ad_account_id, baseline: accounts.data });
                            reload();
                          }, "Starting sync…")
                        }
                      >
                        Sync now
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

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
        <Settings base={base} />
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
  const importableConnections = connections.filter((a) => connectionCapabilitiesOf(a).csv_import);
  const validSelection = importableConnections.some((a) => String(a.id) === selectedConnectionId)
    ? selectedConnectionId
    : "";
  return (
    <Panel
      title="Import CSV"
      hint="Export Ads Manager at the Ads level with daily breakdown and campaign, ad set, and ad IDs. Maximum 9 MB. CSV-only accounts never sync automatically — assign imported ads manually in Assign."
    >
      {!importableConnections.length ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-muted/15 py-8 text-center text-sm text-muted-foreground">
          <p>Add a CSV-only account or connect a Meta API account first in the Meta accounts tab.</p>
          <Button type="button" size="sm" variant="outline" onClick={onAddCsvOnly}>
            <Upload aria-hidden size={14} />
            Add CSV-only account
          </Button>
        </div>
      ) : (
        <form
          method="post"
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
              form.reset();
              done();
            }, "Uploading and importing ad data…");
          }}
        >
          <input type="hidden" name="workspace_id" value={workspace} />
          <p className="mb-3 text-xs text-amber-800 dark:text-amber-300">
            Verify the destination account name and ID before importing — an imported CSV cannot be moved to
            another account from the UI.
          </p>
          <fieldset disabled={action.busy} className={grid}>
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
            <Control
              label="Ads Manager export"
              type="file"
              name="file"
              accept=".csv,text/csv"
              required
              onChange={(event) => {
                setFileError(csvFileError(event.currentTarget.files?.[0]));
              }}
            />
            <Button type="submit" className="self-end">
              Import CSV
            </Button>
          </fieldset>
        </form>
      )}
      {fileError && (
        <p role="alert" className="text-sm text-destructive">
          {fileError}
        </p>
      )}
      {action.busy && <progress aria-label="Import in progress" className="w-full" />}
      {action.notice}
      {summary && (
        <div role="status" className="rounded-xl border border-border bg-card p-4 text-sm">
          <strong>
            {summary.rows_upserted} rows imported · {summary.skipped_rows} skipped
          </strong>
          <p className="mt-1 text-muted-foreground">
            {summary.date_from} – {summary.date_to} · {summary.campaigns} campaigns · {summary.ad_sets} ad
            sets · {summary.ads} ads
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Link imported ads to editors manually in{" "}
            <Link href="/assign" className="font-medium text-primary underline-offset-4 hover:underline">
              Assign
            </Link>
            .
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
    </Panel>
  );
}

const groupDescriptions: Record<string, string> = {
  "Creative weights": "Must total 1. Enter 0.25 for 25%.",
  "Operations weights": "Must total 1. Enter 0.25 for 25%.",
  "Overall weights": "Must total 1 (Creative + Operations + Output Volume).",
  "Output volume": "Leave blank to turn off the volume score unless an editor has their own target.",
};

const groups = {
  "Performance targets": {
    breakeven_roas: "Break-even ROAS",
    target_roas: "Target ROAS",
    target_hook_rate_pct: "Hook rate (%)",
    target_hold_rate_pct: "Hold rate (%)",
    target_outbound_ctr_pct: "Outbound CTR (%)",
    target_win_rate_pct: "Win rate (%)",
  },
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

function WinControls({ settings }: { settings: EditableSettings }) {
  const [rule, setRule] = useState(settings.win_rule);
  return (
    <fieldset className="min-w-0">
      <legend className="text-sm font-semibold">Wins and qualification</legend>
      <p className="mt-1 text-xs text-muted-foreground">
        Controls how creative units qualify and count as winners across Overview and Leaderboard.
      </p>
      <div className={cn(grid, "mt-4")}>
      <Control label="Count wins by">
        <NativeSelect wrapperClassName="w-full" className={selectClass} name="win_unit_mode" defaultValue={settings.win_unit_mode}>
          <option value="unique_video_id">Unique video</option>
          <option value="ad_id">Individual ad</option>
        </NativeSelect>
      </Control>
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
        label={rule === "cpa" ? "Target CPA" : "Target CPA (optional)"}
        name="target_cpa"
        type="number"
        required={rule === "cpa"}
        min="0.0001"
        step="0.0001"
        defaultValue={settings.target_cpa ?? ""}
      />
      <Control
        label={rule === "min_purchases" ? "Purchases to win" : "Purchases to win (optional)"}
        name="min_purchases_for_win"
        type="number"
        required={rule === "min_purchases"}
        min={1}
        max={2147483647}
        step={1}
        defaultValue={settings.min_purchases_for_win ?? ""}
      />
      {(["min_impressions_hook", "min_3s_views_hold", "min_qualified_videos_for_tier"] as const).map(
        (key) => (
          <Control
            key={key}
            name={key}
            label={
              {
                min_impressions_hook: "Minimum hook impressions",
                min_3s_views_hold: "Minimum 3s views for hold",
                min_qualified_videos_for_tier: "Minimum qualified videos for tier",
              }[key]
            }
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
  );
}

function Settings({ base }: { base: string }) {
  const url = base + "/settings";
  const { data, reload, notice } = useResource<{ settings: EditableSettings }>(url);
  const action = useAction();
  const settings = data?.settings;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div>
        <h2 className="text-base font-semibold">Workspace scoring</h2>
        <p className="text-sm text-muted-foreground">
          Scores range from 0 to 100. Each weight group must total 1. Enter 0.25 for 25%.
        </p>
      </div>
      {notice}
      {settings && (
        <form
          method="post"
          key={JSON.stringify(settings)}
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const patch = settingsPatch(new FormData(event.currentTarget), settings);
            void action.run(async () => {
              if (!Object.keys(patch).length) return "No changes to save.";
              await api(url, "PATCH", patch);
              reload();
              return "Scoring settings saved.";
            });
          }}
        >
          <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
            <fieldset disabled={action.busy}>
              <WinControls settings={settings} />
            </fieldset>
          </section>
          {Object.entries(groups).map(([title, fields]) => (
            <section key={title} className="rounded-xl border border-border bg-card p-4 sm:p-6">
              <fieldset disabled={action.busy} className="min-w-0">
                <legend className="text-sm font-semibold">{title}</legend>
                {groupDescriptions[title] && (
                  <p className="mt-1 text-xs text-muted-foreground">{groupDescriptions[title]}</p>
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
            </section>
          ))}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
            <div className="min-w-0 text-sm">{action.notice ?? "Changes apply to future views immediately."}</div>
            <Button type="submit" disabled={action.busy}>
              Save scoring settings
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
