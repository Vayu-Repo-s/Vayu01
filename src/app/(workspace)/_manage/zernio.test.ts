import { readFileSync } from "node:fs";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as shared from "./shared";
import { problem } from "./model";
import {
  connectZernioAdAccount,
  disconnectMetaConnection,
  disconnectSuccessMessage,
  hasZernioReturnParams,
  parseZernioReturnParams,
  PENDING_REMOVAL_MESSAGE,
  removeZernioAccess,
  safeZernioRedirectUrl,
  startConnectedAccountSync,
  startZernioConnect,
  stripZernioQueryParams,
  zernioSwitchLabel,
  zernioUnavailableReason,
  type ZernioAdAccount,
} from "./zernio";

const navSearch = vi.hoisted(() => ({ value: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => "/settings",
  useSearchParams: () => new URLSearchParams(navSearch.value),
}));

vi.mock("radix-ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("radix-ui")>();
  const PassThrough = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    ...actual,
    Dialog: {
      Root: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
        open ? createElement("div", { "data-dialog-open": "true" }, children) : null,
      Portal: PassThrough,
      Overlay: () => null,
      Content: ({ children }: { children?: ReactNode }) =>
        createElement("div", { role: "dialog" }, children),
      Title: ({ children, className }: { children?: ReactNode; className?: string }) =>
        createElement("h2", { className }, children),
      Description: ({ children, className }: { children?: ReactNode; className?: string }) =>
        createElement("p", { className }, children),
      Close: ({
        children,
        disabled,
        "aria-label": ariaLabel,
      }: {
        children?: ReactNode;
        disabled?: boolean;
        "aria-label"?: string;
      }) => createElement("button", { type: "button", disabled, "aria-label": ariaLabel }, children),
    },
  };
});

import { connectionSourceLabel, Setup } from "./setup";
import { DisconnectConnectionModal, ZernioAccountList } from "./zernio-picker";

afterEach(() => {
  navSearch.value = "";
  vi.restoreAllMocks();
});

describe("Zernio Connect Meta helpers", () => {
  it("validates redirect URLs to safe relative paths or https URLs only", () => {
    expect(safeZernioRedirectUrl("/settings?tab=integrations&zernio=pick&workspace=7")).toBe(
      "/settings?tab=integrations&zernio=pick&workspace=7",
    );
    expect(safeZernioRedirectUrl("https://zernio.com/oauth/facebook?state=abc")).toBe(
      "https://zernio.com/oauth/facebook?state=abc",
    );

    for (const unsafe of [
      "",
      "   ",
      " //evil.example/path",
      "//evil.example/path",
      "/\\evil.example/path",
      "http://zernio.com/oauth",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "https://zernio.com/ok\nLocation: evil",
      null,
      undefined,
      123,
    ]) {
      expect(safeZernioRedirectUrl(unsafe)).toBeNull();
    }
  });

  it("parses callback query params for picker, wrong workspace, and all error reasons", () => {
    expect(
      parseZernioReturnParams(
        new URLSearchParams("tab=integrations&zernio=pick&workspace=7"),
        7,
      ),
    ).toEqual({ kind: "pick", selectIntegrations: true, workspaceId: 7 });

    const mismatch = parseZernioReturnParams(
      new URLSearchParams("tab=integrations&zernio=pick&workspace=9"),
      7,
    );
    expect(mismatch.kind).toBe("wrong_workspace");
    if (mismatch.kind === "wrong_workspace") {
      expect(mismatch.targetWorkspaceId).toBe(9);
      expect(mismatch.message).toContain("different workspace");
    }

    const expectedSnippets: Record<string, { text: string; reconnect: boolean }> = {
      cancelled: { text: "cancelled", reconnect: false },
      no_facebook_pages: { text: "Facebook Page", reconnect: false },
      no_ad_accounts: { text: "select an ad account", reconnect: false },
      reconnect_mismatch: { text: "Disconnect first", reconnect: false },
      state_invalid: { text: "expired", reconnect: false },
      forbidden: { text: "permission", reconnect: false },
      billing_required: { text: "Vayu Cloud", reconnect: false },
      reconnect_required: { text: "Reconnect", reconnect: true },
      unavailable: { text: "temporarily unavailable", reconnect: false },
      connect_failed: { text: "Could not finish", reconnect: false },
      unknown_reason: { text: "Could not finish", reconnect: false },
    };

    for (const [code, expected] of Object.entries(expectedSnippets)) {
      const parsed = parseZernioReturnParams(
        new URLSearchParams(`tab=integrations&zernio_error=${code}`),
        7,
      );
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") {
        expect(parsed.message).toContain(expected.text);
        expect(parsed.canReconnect).toBe(expected.reconnect);
      }
    }

    expect(hasZernioReturnParams(new URLSearchParams("tab=integrations&zernio=pick"))).toBe(true);
    expect(hasZernioReturnParams(new URLSearchParams("tab=integrations"))).toBe(false);
    expect(
      stripZernioQueryParams(
        "https://app.vayu.test/settings?tab=integrations&zernio=pick&workspace=7&keep=1#top",
      ),
    ).toBe("/settings?tab=integrations&keep=1#top");
    expect(
      stripZernioQueryParams(
        "https://app.vayu.test/settings?tab=integrations&zernio_error=cancelled",
      ),
    ).toBe("/settings?tab=integrations");
  });

  it("maps Zernio API error reasons and Retry-After headers", () => {
    expect(problem(409, { reason: "zernio_reconnect_required" })).toContain("sign in again");
    expect(problem(409, { reason: "zernio_not_connected" })).toContain("Connect Meta first");
    expect(problem(409, { reason: "sync_running" })).toContain("sync is running");
    expect(problem(409, { reason: "currency_mismatch" })).toContain("currency");
    expect(problem(422, { reason: "ad_account_unavailable" })).toContain("can't read this ad account");
    expect(problem(429, { reason: "zernio_throttled" }, false, { retryAfter: "90" })).toBe(
      "Meta asked us to slow down. Try again in 1 minute 30 seconds.",
    );
    expect(problem(429, { reason: "zernio_throttled" })).toBe(
      "Meta asked us to slow down. Wait a minute and retry.",
    );
    expect(problem(502, { reason: "zernio_failed" })).toContain("Meta could not be reached");
    expect(problem(503, { reason: "zernio_disabled" })).toContain("Connect Meta isn't set up");
    expect(problem(503, { reason: "app_url_missing" })).toContain("APP_URL");
    expect(problem(503, { reason: "zernio_unavailable" })).toContain("temporarily unavailable");
  });

  it("validates start URLs and passes reconnect when requested", async () => {
    const request = vi.fn().mockResolvedValue({
      url: "https://zernio.example/login",
      already_connected: false,
    });
    const started = await startZernioConnect({
      workspaceId: 7,
      reconnect: true,
      request: request as unknown as typeof shared.api,
    });
    expect(started).toEqual({ url: "https://zernio.example/login", alreadyConnected: false });
    expect(request).toHaveBeenCalledWith(
      "/api/meta/zernio/start",
      "POST",
      { workspace_id: 7, reconnect: true },
      undefined,
    );

    const badRequest = vi.fn().mockResolvedValue({ url: "//evil.example", already_connected: false });
    await expect(
      startZernioConnect({
        workspaceId: 7,
        request: badRequest as unknown as typeof shared.api,
      }),
    ).rejects.toThrow("Could not open Meta sign-in");
  });

  it("connects an ad account and starts initial Meta sync through shared UI helpers", async () => {
    const connection = { id: 42, ad_account_id: "act_123", display_name: "Main Brand" };
    const connectReq = vi.fn().mockResolvedValue({ connection });
    const connected = await connectZernioAdAccount({
      workspaceId: 7,
      adAccountId: "act_123",
      request: connectReq as unknown as typeof shared.api,
    });
    expect(connected).toEqual(connection);
    expect(connectReq).toHaveBeenCalledWith(
      "/api/meta/zernio/connect",
      "POST",
      { workspace_id: 7, ad_account_id: "act_123" },
      undefined,
    );

    const syncOkReq = vi.fn().mockResolvedValue({ ok: true });
    await startConnectedAccountSync({
      connection,
      workspaceId: 7,
      request: syncOkReq as unknown as typeof shared.api,
    });
    expect(syncOkReq).toHaveBeenCalledWith("/api/meta/sync", "POST", {
      connection_id: 42,
      workspace_id: 7,
    });

    const syncFailReq = vi
      .fn()
      .mockRejectedValue(new shared.ApiError("Sync is temporarily limited.", 429));
    await expect(
      startConnectedAccountSync({
        connection,
        workspaceId: 7,
        request: syncFailReq as unknown as typeof shared.api,
      }),
    ).rejects.toThrow("Connected Main Brand, but could not start sync: Sync is temporarily limited.");
  });

  it("handles disconnect and workspace-level remove-access retries", async () => {
    const disconnectReq = vi.fn().mockResolvedValue({
      connection: { id: 10, ad_account_id: "act_55", display_name: "Store" },
      zernio_access_removed: false,
    });
    const res = await disconnectMetaConnection({
      connectionId: 10,
      workspaceId: 7,
      request: disconnectReq as unknown as typeof shared.api,
    });
    expect(res.zernio_access_removed).toBe(false);
    expect(disconnectReq).toHaveBeenCalledWith(
      "/api/meta/connections/10/disconnect",
      "POST",
      { workspace_id: 7 },
      undefined,
    );

    const removeReq = vi.fn().mockResolvedValue({ zernio_access_removed: true });
    const removed = await removeZernioAccess({
      workspaceId: 7,
      request: removeReq as unknown as typeof shared.api,
    });
    expect(removed).toEqual({ zernio_access_removed: true });
    expect(removeReq).toHaveBeenCalledWith(
      "/api/meta/zernio/remove-access",
      "POST",
      { workspace_id: 7 },
      undefined,
    );

    expect(disconnectSuccessMessage(true)).toContain("CSV-only");
    expect(disconnectSuccessMessage(null)).toContain("CSV-only");
    expect(disconnectSuccessMessage(false)).toBeNull();
    expect(PENDING_REMOVAL_MESSAGE).toContain("Finish removing Facebook access");
  });

  it("keeps zernio.ts free of type assertions and uses wrap-anywhere for alerts", () => {
    const zernioSource = readFileSync(new URL("./zernio.ts", import.meta.url), "utf8");
    expect(zernioSource).not.toMatch(/\bas\s+\w/);

    const sharedSource = readFileSync(new URL("./shared.tsx", import.meta.url), "utf8");
    expect(sharedSource).toContain('role="alert" className="min-w-0 text-sm text-destructive wrap-anywhere"');

    const pickerSource = readFileSync(new URL("./zernio-picker.tsx", import.meta.url), "utf8");
    expect(pickerSource).toContain("preventDismiss={busy}");
    expect(pickerSource).toContain("disableCloseButton={busy}");
    expect(pickerSource).toContain("if (!next && busyRef.current) return;");

    const setupSource = readFileSync(new URL("./setup.tsx", import.meta.url), "utf8");
    expect(setupSource).toContain("baseline: latestAccountsDataRef.current");
  });
});

describe("Zernio Connect Meta UI", () => {
  it("shows Connect Meta when zernio_enabled is true and uses provider/capabilities over has_token", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        zernio_enabled: true,
        zernio_pending_removal: false,
        connections: [
          {
            id: 1,
            ad_account_id: "act_900",
            display_name: "Zernio Store",
            currency: "USD",
            provider: "zernio",
            mode: "api",
            has_token: false,
            capabilities: { test: true, sync: true, csv_import: true },
            status: "active",
            last_synced_at: null,
            last_sync_error: null,
          },
          {
            id: 2,
            ad_account_id: "act_901",
            display_name: "CSV Pilot",
            currency: "INR",
            provider: "csv_only",
            mode: "csv_only",
            has_token: false,
            capabilities: { test: false, sync: false, csv_import: true },
            status: "never_synced",
            last_synced_at: null,
            last_sync_error: null,
          },
        ],
        settings: {},
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
    expect(html).toContain("Connect Meta account");
    expect(html).not.toMatch(/Manual token|access_token|token_expires_at/i);
    expect(html).toContain("Add CSV-only account");
    expect(html).toContain("Connected via Meta");
    expect(html).toContain("Disconnect");
    expect(html).toContain("Test");
    expect(html).toContain("Sync now");
    expect(html).toContain("Import CSV");
    expect(html).toContain("Advanced scoring &amp; weights");
    expect(connectionSourceLabel({ provider: "zernio", mode: "api", has_token: false })).toBe(
      "Connected via Meta",
    );
    expect(connectionSourceLabel({ provider: "meta_token", mode: "api", has_token: true })).toBe(
      "Legacy Meta connection",
    );
    expect(connectionSourceLabel({ provider: "csv_only", mode: "csv_only", has_token: false })).toBe(
      "CSV import",
    );
  });

  it("shows the Connect Meta empty panel once without duplicate header buttons and hides Connect Meta when disabled", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: { zernio_enabled: true, zernio_pending_removal: false, connections: [], settings: {} },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });
    const enabledEmpty = renderToStaticMarkup(
      createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }),
    );
    const accountsPanel = enabledEmpty.split('id="settings-panel-csv"')[0] ?? "";
    expect(accountsPanel).toContain("Connect a Meta ad account");
    expect(accountsPanel.match(/Connect Meta account<\/button>/g)).toHaveLength(1);
    expect(accountsPanel.match(/Add CSV-only account<\/button>/g)).toHaveLength(1);
    expect(accountsPanel).not.toContain("Paste a manual token instead");

    vi.spyOn(shared, "useResource").mockReturnValue({
      data: { zernio_enabled: false, zernio_pending_removal: false, connections: [], settings: {} },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });
    const disabledEmpty = renderToStaticMarkup(
      createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }),
    );
    expect(disabledEmpty).not.toContain(">Connect Meta account<");
    expect(disabledEmpty).toContain("Add CSV-only Meta ad account");
  });

  it("renders a persistent non-dismissible pending-removal banner whenever zernio_pending_removal is true", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        zernio_enabled: true,
        zernio_pending_removal: true,
        connections: [
          {
            id: 2,
            ad_account_id: "act_901",
            display_name: "CSV Pilot",
            currency: "INR",
            provider: "csv_only",
            mode: "csv_only",
            has_token: false,
            capabilities: { test: false, sync: false, csv_import: true },
            status: "never_synced",
            last_synced_at: null,
            last_sync_error: null,
          },
        ],
        settings: {},
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
    expect(html).toContain('role="alert"');
    expect(html).toContain("Finish removing Facebook access");
    expect(html).not.toContain(">Dismiss<");
  });

  it("opens the picker on ?zernio=pick only when zernio_enabled is true and handles callback errors", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: { zernio_enabled: false, connections: [], settings: {} },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });
    navSearch.value = "tab=integrations&zernio=pick&workspace=7";
    const disabledPickHtml = renderToStaticMarkup(
      createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }),
    );
    expect(disabledPickHtml).not.toContain('data-dialog-open="true"');

    vi.spyOn(shared, "useResource").mockReturnValue({
      data: { zernio_enabled: true, connections: [], settings: {} },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });
    const enabledPickHtml = renderToStaticMarkup(
      createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }),
    );
    expect(enabledPickHtml).toContain('data-dialog-open="true"');

    navSearch.value = "tab=integrations&zernio_error=reconnect_required";
    const reconnectHtml = renderToStaticMarkup(
      createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }),
    );
    expect(reconnectHtml).toContain('role="alert"');
    expect(reconnectHtml).toContain("Click Reconnect to sign in again");
    expect(reconnectHtml).toContain(">Reconnect<");

    navSearch.value = "tab=integrations&zernio_error=no_facebook_pages";
    const noPagesHtml = renderToStaticMarkup(
      createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }),
    );
    expect(noPagesHtml).toContain("at least one Facebook Page");

    navSearch.value = "tab=integrations&zernio=pick&workspace=99";
    const mismatchHtml = renderToStaticMarkup(
      createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }),
    );
    expect(mismatchHtml).toContain("different workspace");
    expect(mismatchHtml).not.toContain('data-dialog-open="true"');
  });

  it("renders picker rows with account-specific aria-labels for all account states", () => {
    const accounts: ZernioAdAccount[] = [
      {
        id: "act_1",
        name: "Already Linked",
        currency: "USD",
        account_status: 1,
        selectable: true,
        already_connected: true,
        connection: { id: 1, provider: "zernio" },
      },
      {
        id: "act_2",
        name: "Manual Account",
        currency: "INR",
        account_status: 1,
        selectable: true,
        already_connected: false,
        connection: { id: 2, provider: "meta_token" },
      },
      {
        id: "act_3",
        name: "CSV Account",
        currency: "USD",
        account_status: 1,
        selectable: true,
        already_connected: false,
        connection: { id: 3, provider: "csv_only" },
      },
      {
        id: "act_4",
        name: "Disabled Account",
        currency: "USD",
        account_status: 2,
        selectable: false,
        already_connected: false,
        connection: null,
      },
      {
        id: "act_5",
        name: "Fresh Account",
        currency: "EUR",
        account_status: 1,
        selectable: true,
        already_connected: false,
        connection: null,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(ZernioAccountList, {
        accounts,
        busy: false,
        connectingId: null,
        onSelect: vi.fn(),
      }),
    );

    expect(html).toContain('aria-label="Already Linked already connected"');
    expect(html).toContain('aria-label="Switch from manual for Manual Account"');
    expect(html).toContain('aria-label="Switch from CSV for CSV Account"');
    expect(html).toContain('aria-label="Disabled Account unavailable"');
    expect(html).toContain('aria-label="Connect Fresh Account"');
    expect(html).toContain("Existing ads &amp; history are kept.");
    expect(html).toContain("Unavailable · disabled in Meta");
    expect(zernioSwitchLabel("meta_token")).toBe("Switch from manual");
    expect(zernioSwitchLabel("csv_only")).toBe("Switch from CSV");
    expect(zernioSwitchLabel("zernio")).toBeNull();
    expect(zernioUnavailableReason(2)).toBe("Unavailable · disabled in Meta");
    expect(zernioUnavailableReason(null)).toBe("Unavailable in Meta");
  });

  it("renders the Disconnect confirmation dialog explaining CSV-only switch and history retention", () => {
    const html = renderToStaticMarkup(
      createElement(DisconnectConnectionModal, {
        connection: { id: 5, ad_account_id: "act_500", display_name: "Main Brand" },
        workspaceId: 7,
        onClose: vi.fn(),
        onDisconnected: vi.fn(),
      }),
    );
    expect(html).toContain("Disconnect Main Brand?");
    expect(html).toContain("CSV-only");
    expect(html).toContain("keeps all existing ads and metrics");
  });
});
