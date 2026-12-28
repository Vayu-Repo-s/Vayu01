import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as shared from "./shared";
import { canRemoveMember, Catalog, RemoveMemberDetails, Team } from "./catalog";
import { problem, settingsPatch } from "./model";
import { createFocusReturn } from "./confirm-focus";
import { AssignForm, Connect, parseConnectFilter } from "./connect";
import { NativeSelect } from "./native-select";
import {
  hydrationNote,
  metaConnectionTestPayload,
  metaSyncPayload,
  pauseNote,
  resolveSettingsTab,
  Setup,
  syncSummary,
} from "./setup";

const navSearch = vi.hoisted(() => ({ value: "" }));
vi.mock("../shell", () => ({ metricsUpdatedEvent: "vayu:metrics-updated" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => "/assign",
  useSearchParams: () => new URLSearchParams(navSearch.value),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("management screens redesign", () => {
  it("renders Team with underlined section tabs and preserves all panels mounted", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        members: [{ user_id: "u1", role: "owner", created_at: "2026-01-01" }],
        editors: [],
        invites: [],
        products: [{ id: 1, name: "Serum", breakeven_roas: 2, target_roas: 3, is_active: true }],
        enabled: false,
        rotated_at: null,
        disabled_at: null,
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Team, { base: "/api/workspaces/7", owner: true }));
    expect(html).toContain('role="tablist"');
    expect(html).toContain("Products");
    expect(html).toContain("Members &amp; invites");
    expect(html).toContain("Admin code");
    expect(html).toContain('id="team-panel-products"');
    expect(html).toContain('id="team-panel-members"');
    expect(html).toContain('id="team-panel-admin-code"');
    expect(html).toContain("Primary Admin");
    expect(html).toContain("Serum");
    expect(html).not.toMatch(/\bOwner\b/);
    expect(html).not.toContain(">Remove<");
  });

  it("gates member Remove buttons by actor role and sole-owner protection", () => {
    expect(canRemoveMember({ actorIsOwner: true, targetRole: "owner", ownerCount: 1 })).toBe(false);
    expect(canRemoveMember({ actorIsOwner: true, targetRole: "owner", ownerCount: 2 })).toBe(true);
    expect(canRemoveMember({ actorIsOwner: true, targetRole: "admin", ownerCount: 1 })).toBe(true);
    expect(canRemoveMember({ actorIsOwner: true, targetRole: "editor", ownerCount: 1 })).toBe(true);
    expect(canRemoveMember({ actorIsOwner: false, targetRole: "owner", ownerCount: 2 })).toBe(false);
    expect(canRemoveMember({ actorIsOwner: false, targetRole: "admin", ownerCount: 1 })).toBe(false);
    expect(canRemoveMember({ actorIsOwner: false, targetRole: "editor", ownerCount: 1 })).toBe(true);

    const mockMembers = (members: { user_id: string; role: string; created_at: string }[]) =>
      vi.spyOn(shared, "useResource").mockImplementation((url) => ({
        data: url.endsWith("/members")
          ? { members }
          : url.endsWith("/editors")
            ? { editors: [] }
            : url.endsWith("/invites")
              ? { invites: [] }
              : { products: [], enabled: false, rotated_at: null, disabled_at: null },
        error: undefined,
        notice: null,
        reload: vi.fn(),
      }));

    mockMembers([
      { user_id: "o1", role: "owner", created_at: "2026-01-01" },
      { user_id: "o2", role: "owner", created_at: "2026-01-02" },
      { user_id: "a1", role: "admin", created_at: "2026-01-03" },
      { user_id: "e1", role: "editor", created_at: "2026-01-04" },
    ]);
    const ownerMulti = renderToStaticMarkup(
      createElement(Team, { base: "/api/workspaces/7", owner: true, currentUserId: "o1" }),
    );
    expect(ownerMulti.match(/aria-label="Remove /g)).toHaveLength(4);

    const adminView = renderToStaticMarkup(
      createElement(Team, { base: "/api/workspaces/7", owner: false, currentUserId: "a1" }),
    );
    expect(adminView.match(/aria-label="Remove /g)).toHaveLength(1);
    expect(adminView).toContain('aria-label="Remove e1"');
    expect(adminView).not.toContain('aria-label="Remove o1"');
    expect(adminView).not.toContain('aria-label="Remove a1"');
  });

  it("warns appropriately when removing an editor, owner, or yourself and maps member errors", () => {
    const editorHtml = renderToStaticMarkup(
      createElement(RemoveMemberDetails, { memberRole: "editor", displayName: "Nia", isSelf: false }),
    );
    expect(editorHtml).toContain("unlinked from their account");
    expect(editorHtml).toContain("archive their editor profile");
    expect(editorHtml).toContain("rotate the join code");
    expect(editorHtml).toContain("pending invites");

    const ownerHtml = renderToStaticMarkup(
      createElement(RemoveMemberDetails, { memberRole: "owner", displayName: "Sam", isSelf: true }),
    );
    expect(ownerHtml).toContain("If you pay for the billing plan, cancel it first.");
    expect(ownerHtml).not.toContain("this Primary Admin");
    expect(ownerHtml).toContain("billing portal");
    expect(ownerHtml).toContain("removing yourself");

    const otherOwnerHtml = renderToStaticMarkup(
      createElement(RemoveMemberDetails, { memberRole: "owner", displayName: "Lee", isSelf: false }),
    );
    expect(otherOwnerHtml).toContain("If this Primary Admin pays for the billing plan, cancel it first.");

    expect(problem(403, { reason: "member_owner_only" })).toContain("workspace owner");
    expect(problem(404, { message: "Member not found." })).toBe("Member not found.");
    expect(problem(422, { reason: "active_billing_payer" })).toBe(
      "This person pays for the plan. Cancel it first; you can remove them once the paid period ends.",
    );
    expect(problem(422, { reason: "last_owner_required", message: "A workspace needs at least one owner." })).toBe(
      "A workspace needs at least one owner.",
    );

    const catalogSource = readFileSync(new URL("./catalog.tsx", import.meta.url), "utf8");
    expect(catalogSource).toContain('window.location.replace("/")');
    expect(catalogSource).toContain("membersHeadingRef.current?.focus()");
    expect(catalogSource).toContain("error.status === 404");
  });

  it("renders Setup with Meta accounts, CSV import, and Workspace scoring tabs mounted", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        connections: [
          {
            id: 1,
            ad_account_id: "act_123",
            display_name: "Main",
            currency: "INR",
            has_token: true,
            status: "active",
            last_synced_at: null,
            last_sync_error: null,
          },
        ],
        settings: {
          win_rule: "roas",
          win_unit_mode: "unique_video_id",
          min_spend_qualified: 50,
          target_roas: 2.5,
          target_cpa: null,
          min_purchases_for_win: null,
          min_impressions_hook: 100,
          min_3s_views_hold: 50,
          min_qualified_videos_for_tier: 3,
          breakeven_roas: 1.8,
          target_hook_rate_pct: 30,
          target_hold_rate_pct: 20,
          target_outbound_ctr_pct: 1.5,
          target_win_rate_pct: 25,
          target_avg_revisions: 2,
          target_response_hours: 4,
          target_creation_hours: 24,
          target_revision_hours: 12,
          matrix_split_score: 70,
          tier_strong_score: 70,
          tier_excellent_score: 85,
          w_creative_roas: 0.4,
          w_creative_win_rate: 0.2,
          w_creative_hook_rate: 0.15,
          w_creative_hold_rate: 0.15,
          w_creative_outbound_ctr: 0.1,
          w_ops_creation_time: 0.3,
          w_ops_revisions: 0.25,
          w_ops_revision_time: 0.25,
          w_ops_response_time: 0.2,
          creative_weight: 0.7,
          operations_weight: 0.3,
        },
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
    expect(html).toContain('role="tablist"');
    expect(html).toContain("Meta accounts");
    expect(html).toContain("CSV import");
    expect(html).toContain("Workspace scoring");
    expect(html).toContain('id="settings-panel-accounts"');
    expect(html).toContain('id="settings-panel-csv"');
    expect(html).toContain('id="settings-panel-scoring"');
    expect(html).toContain("Add CSV-only account");
    expect(html).toContain('type="hidden" name="workspace_id" value="7"');
    expect(metaConnectionTestPayload(1, 7)).toEqual({ connection_id: 1, workspace_id: 7 });
    expect(metaSyncPayload(1, 7)).toEqual({ connection_id: 1, workspace_id: 7 });
  });

  it("shows why a Meta connection failed instead of 'No sync yet'", () => {
    const connection = {
      id: 1,
      ad_account_id: "act_123",
      display_name: "Main",
      currency: "INR",
      has_token: true,
      status: "error",
      last_synced_at: null,
      last_sync_error: "Meta rejected the access token <b>x</b>.",
    };
    const render = (item: object) => {
      vi.spyOn(shared, "useResource").mockReturnValue({
        data: { connections: [item], settings: {} },
        error: undefined,
        notice: null,
        reload: vi.fn(),
      });
      return renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
    };
    const failed = render(connection);
    expect(failed).toContain("Last sync failed");
    expect(failed).toContain("Meta rejected the access token &lt;b&gt;x&lt;/b&gt;.");
    expect(failed).not.toContain("No sync yet");
    expect(failed).toMatch(/<p class="[^"]*text-destructive[^"]*">Meta rejected/);

    const healthy = render({ ...connection, status: "active", last_sync_error: null });
    expect(healthy).toContain("No sync yet");
    expect(healthy).not.toContain("Last sync failed");
  });

  it("explains pending ad details and a Meta pause on the card, never while syncing", () => {
    const connection = {
      id: 1,
      ad_account_id: "act_123",
      display_name: null,
      currency: "INR",
      has_token: true,
      status: "delayed",
      last_synced_at: null,
      last_sync_error: "Meta asked us to slow down.",
      next_sync_allowed_at: "2026-12-21T10:15:00Z",
      pending_hydration_count: 595,
      last_hydration_note: "Stopped at 90% of Meta's usage limit.",
    };
    const render = (item: object) => {
      vi.spyOn(shared, "useResource").mockReturnValue({
        data: { connections: [item], settings: {} },
        error: undefined,
        notice: null,
        reload: vi.fn(),
      });
      return renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
    };
    const paused = render(connection);
    expect(paused).toContain(
      "Details &amp; thumbnails pending for 595 ads — click Sync now to continue. Stopped at 90% of Meta&#x27;s usage limit.",
    );
    expect(paused).toContain("Paused by Meta rate limit — click Sync now after ");
    expect(paused).not.toMatch(/resumes automatically/i);

    const syncing = render({ ...connection, status: "syncing" });
    expect(syncing).not.toContain("Details &amp; thumbnails pending");
    expect(syncing).not.toContain("Paused by Meta rate limit");

    // Backends that omit the new fields keep working.
    const legacy = render({ ...connection, pending_hydration_count: undefined, last_hydration_note: undefined, next_sync_allowed_at: undefined });
    expect(legacy).not.toContain("pending for");
    expect(legacy).not.toContain("Paused by Meta rate limit");
  });

  it("words the pending-details and pause notes", () => {
    expect(hydrationNote({ status: "active", pending_hydration_count: 1 })).toBe(
      "Details & thumbnails pending for 1 ad — click Sync now to continue.",
    );
    expect(hydrationNote({ status: "active", pending_hydration_count: 0 })).toBeNull();
    expect(hydrationNote({ status: "active" })).toBeNull();
    expect(hydrationNote({ status: "syncing", pending_hydration_count: 4 })).toBeNull();
    expect(hydrationNote({ status: "error", pending_hydration_count: 4, last_hydration_note: "  " })).toBe(
      "Details & thumbnails pending for 4 ads — click Sync now to continue.",
    );
    expect(pauseNote({ status: "active", next_sync_allowed_at: "2026-12-21T10:15:00Z" })).toBeNull();
    expect(pauseNote({ status: "delayed", next_sync_allowed_at: null })).toBeNull();
    expect(pauseNote({ status: "delayed", next_sync_allowed_at: "garbage" })).toBeNull();
  });

  it("describes the last sync without hiding an earlier success", () => {
    const base = { status: "active", last_synced_at: null, last_sync_error: null };
    const time = "2026-12-20T10:00:00Z";
    const when = new Date(time).toLocaleString();
    expect(syncSummary(base)).toBe("No sync yet");
    expect(syncSummary({ ...base, status: "error" })).toBe("Last sync failed");
    expect(syncSummary({ ...base, status: "delayed", last_sync_error: "Meta is busy." })).toBe("No sync yet");
    expect(syncSummary({ ...base, last_synced_at: time })).toBe("Last sync " + when);
    expect(syncSummary({ status: "error", last_synced_at: time, last_sync_error: "Failed." })).toBe(
      "Last successful sync " + when,
    );
    expect(syncSummary({ status: "never_synced", last_synced_at: null, last_sync_error: null, mode: "csv_only" })).toBe(
      "Manual CSV import · No automatic sync",
    );
  });

  it("makes CSV-only setup obvious without a token field in empty state", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: { connections: [], settings: {} },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
    expect(html).toContain("Add CSV-only Meta ad account");
    expect(html).not.toContain("Meta API (Own brand)");
    expect(html).toContain("Add CSV-only account");
    expect(html).toContain('name="ad_account_id"');
    expect(html).toContain('name="display_name"');
    expect(html).not.toContain('name="access_token"');
    expect(html).toContain("Link ads manually in Assign");
  });

  it("drives account controls from capabilities and never shows never_synced as a fault for CSV-only", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        connections: [
          {
            id: 10,
            ad_account_id: "act_100",
            display_name: "Pilot Client",
            currency: "INR",
            has_token: false,
            mode: "csv_only",
            capabilities: { test: false, sync: false, csv_import: true },
            status: "never_synced",
            last_synced_at: null,
            last_sync_error: null,
            pending_hydration_count: 0,
            last_hydration_note: null,
          },
          {
            id: 11,
            ad_account_id: "act_200",
            display_name: "Blocked Account",
            currency: "USD",
            has_token: false,
            mode: "csv_only",
            capabilities: { test: false, sync: false, csv_import: false },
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
    expect(html).toContain("Pilot Client");
    expect(html).toContain("CSV-only");
    expect(html).toContain("Manual CSV import · No automatic sync");
    expect(html).not.toContain("never_synced");
    expect(html).not.toContain("Last sync failed");
    expect(html).not.toContain("bg-destructive/12");
    expect(html).not.toMatch(/<p class="[^"]*text-destructive/);
    expect(html).not.toContain(">Test<");
    expect(html).not.toContain(">Sync now<");
    expect(html).toContain(">Import CSV<");
    expect(html).toContain("act_100 · Pilot Client (CSV-only)");
    expect(html).toContain(
      "Double-check the account before importing — imported rows stay in this account.",
    );
    // Account with csv_import: false is excluded from CSV import selector
    expect(html).not.toContain("act_200 · Blocked Account (CSV-only)");
  });

  it("renders Editors roster first without an inline add form", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        editors: [
          {
            id: 2,
            display_name: "Nia Rao",
            level: "editor",
            user_id: "u2",
            avatar_url: null,
            notes: "Hooks specialist",
            is_active: true,
          },
        ],
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Catalog, { base: "/api/workspaces/7", kind: "editors" }));
    expect(html).toContain("Nia Rao");
    expect(html).toContain("Hooks specialist");
    expect(html).toContain("Add editor");
    expect(html).toContain("Show archived");
    expect(html).toContain('href="/editors/2"');
    expect(html).not.toContain('name="display_name"');
  });

  it("groups Assign targets into review queue status sections", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        editors: [{ id: 1, name: "Nia", is_active: true }],
        products: [{ id: 2, name: "Serum", is_active: true }],
        targets: [
          {
            scope: "ad",
            id: 1,
            name: "Ready Ad",
            path: "C / S / 1",
            links: [],
            inherited: [],
          },
          {
            scope: "ad",
            id: 2,
            name: "Review Ad",
            path: "C / S / 2",
            links: [],
            inherited: [],
          },
          {
            scope: "ad",
            id: 3,
            name: "Direct Ad",
            path: "C / S / 3",
            links: [{ id: 9, editor_id: 1, product_id: 2, role: "hook" }],
            inherited: [],
          },
          {
            scope: "ad",
            id: 4,
            name: "Inherited Ad",
            path: "C / S / 4",
            links: [],
            inherited: [{ link_id: 10, source_scope: "campaign", editor_id: 1, product_id: 2, role: "body" }],
          },
        ],
        suggestions: new Map([
          [
            "ad:1",
            {
              target: { scope: "ad", id: 1, name: "Ready Ad" },
              approve: { target: { scope: "ad", id: 1 }, editor_id: 1, product_id: 2, role: "full" },
            },
          ],
        ]),
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Connect, { base: "/api/workspaces/7" }));
    expect(html).toContain("Ready to approve");
    expect(html).toContain("Needs manual review");
    expect(html).toContain("Linked");
    expect(html).not.toContain("Direct links");
    expect(html).toContain("Inherited only");
    expect(html).toContain("Ready Ad");
    expect(html).toContain("Approve");
    expect(html).toContain("Inherited from campaign");
  });

  it("marks classifier links Auto-linked, keeps no-product links clean and offers Auto-classify", () => {
    const ad = (id: number, name: string, over: object) => ({
      scope: "ad" as const,
      id,
      name,
      path: `C / S / ${id}`,
      links: [],
      inherited: [],
      ...over,
    });
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        editors: [{ id: 1, name: "Nia", is_active: true }],
        products: [{ id: 2, name: "Serum", is_active: true }],
        targets: [
          ad(1, "Auto Ad", { links: [{ id: 20, editor_id: 1, product_id: null, role: "full", source: "auto_ai" }] }),
          ad(2, "Manual Ad", { links: [{ id: 21, editor_id: 1, product_id: 2, role: "hook", source: "manual" }] }),
          ad(3, "Child Ad", {
            inherited: [{ link_id: 20, source_scope: "ad_set", editor_id: 1, product_id: null, role: "full" }],
          }),
          ad(4, "Plain Ad", {}),
        ],
        suggestions: new Map([
          [
            "ad:4",
            {
              target: { scope: "ad", id: 4, name: "Plain Ad" },
              approve: { target: { scope: "ad", id: 4 }, editor_id: 1, product_id: null, role: "cta" },
            },
          ],
        ]),
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Connect, { base: "/api/workspaces/7" }));
    expect(html).toContain("Auto-classify ad sets");
    // One badge on the auto link, one on the ad that inherits it; the manual link has none.
    expect(html.match(/Auto-linked<\/span>/g)).toHaveLength(2);
    expect(html).toContain("Nia · Workspace default · Full video");
    expect(html).toContain("Inherited from ad set · Nia · Workspace default · Full video");
    expect(html).toContain("Nia · Serum · Hook");
    expect(html).toContain("Suggested · Nia · Workspace default · CTA");
    expect(html).not.toContain("null");
    expect(html).not.toContain("Product #");
  });

  it("assigns with the product optional and the Workspace default pre-selected", () => {
    const html = renderToStaticMarkup(
      createElement(AssignForm, {
        target: {
          scope: "ad_set",
          id: 5,
          links: [
            { id: 1, scope: "ad_set", role: "hook", editor_id: 1, product_id: null, source: "manual", assigned_at: "2026-12-21T00:00:00Z" },
          ],
        },
        editors: [
          { id: 1, name: "Nia", is_active: true },
          { id: 2, name: "Old Editor", is_active: false },
        ],
        products: [{ id: 2, name: "Serum", is_active: true }],
        busy: false,
        onSave: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    const product = html.match(/<select[^>]*name="product_id"[^>]*>/)?.[0] ?? "";
    expect(product).not.toBe("");
    expect(product).not.toContain("required");
    expect(html).toContain("Product (optional)");
    expect(html).toContain(">Workspace default</option>");
    expect(html).toContain(">Serum</option>");
    expect(html).not.toContain("Old Editor");
    expect(html.match(/<select[^>]*name="editor_id"[^>]*>/)?.[0]).toContain("required");
    expect(html.match(/<select[^>]*name="role"[^>]*>/)?.[0]).toContain("required");
  });

  it("groups >30 mixed Assign targets before paginating so no category is hidden", () => {
    const reviewTargets = Array.from({ length: 35 }, (_, i) => ({
      scope: "ad" as const,
      id: i + 1,
      name: `Review Ad ${i + 1}`,
      path: `C / S / ${i + 1}`,
      links: [],
      inherited: [],
    }));
    const targets = [
      ...reviewTargets,
      {
        scope: "ad" as const,
        id: 100,
        name: "Late Ready Ad",
        path: "C / S / 100",
        links: [],
        inherited: [],
      },
      {
        scope: "ad" as const,
        id: 101,
        name: "Late Direct Ad",
        path: "C / S / 101",
        links: [{ id: 50, editor_id: 1, product_id: 2, role: "hook" }],
        inherited: [],
      },
      {
        scope: "ad" as const,
        id: 102,
        name: "Late Inherited Ad",
        path: "C / S / 102",
        links: [],
        inherited: [
          { link_id: 51, source_scope: "campaign", editor_id: 1, product_id: 2, role: "body" },
        ],
      },
    ];
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        editors: [{ id: 1, name: "Nia", is_active: true }],
        products: [{ id: 2, name: "Serum", is_active: true }],
        targets,
        suggestions: new Map([
          [
            "ad:100",
            {
              target: { scope: "ad", id: 100, name: "Late Ready Ad" },
              approve: { target: { scope: "ad", id: 100 }, editor_id: 1, product_id: 2, role: "full" },
            },
          ],
        ]),
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Connect, { base: "/api/workspaces/7" }));
    expect(html).toContain("Late Ready Ad");
    expect(html).toContain("Late Direct Ad");
    expect(html).toContain("Late Inherited Ad");
    expect(html).toContain("Review Ad 30");
    expect(html).not.toContain("Review Ad 31");
    expect(html).toContain("Show more (5 remaining)");
  });

  it("renders ad thumbnails with no-referrer lazy cover imgs and fallback tiles for null URLs", () => {
    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        editors: [],
        products: [],
        targets: [
          {
            scope: "ad",
            id: 1,
            name: "Thumb Ad",
            path: "C / S / 1",
            thumbnail_url: "https://cdn.example.com/thumb.jpg",
            links: [],
            inherited: [],
          },
          {
            scope: "ad",
            id: 2,
            name: "Null Thumb Ad",
            path: "C / S / 2",
            thumbnail_url: null,
            links: [],
            inherited: [],
          },
          {
            scope: "campaign",
            id: 3,
            name: "Campaign Row",
            path: "camp_3",
            thumbnail_url: "https://cdn.example.com/should-not-render.jpg",
            links: [],
          },
          {
            scope: "ad_set",
            id: 4,
            name: "Ad Set Row",
            path: "C / set_4",
            thumbnail_url: "https://cdn.example.com/should-not-render-2.jpg",
            links: [],
          },
        ],
        suggestions: new Map(),
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const adHtml = renderToStaticMarkup(createElement(Connect, { base: "/api/workspaces/7" }));
    expect(adHtml).toContain('src="https://cdn.example.com/thumb.jpg"');
    expect(adHtml).toContain('referrerPolicy="no-referrer"');
    expect(adHtml).toContain('loading="lazy"');
    expect(adHtml).toContain('decoding="async"');
    expect(adHtml).toContain("object-cover");
    expect(adHtml).toContain('alt="Thumbnail for Thumb Ad"');
    expect(adHtml).not.toContain('alt="Thumbnail for Null Thumb Ad"');
    expect(adHtml).not.toContain("should-not-render");
  });

  it("reads initial Assign filter from useSearchParams without window.location", () => {
    expect(parseConnectFilter("ready")).toBe("ready");
    expect(parseConnectFilter("review")).toBe("review");
    expect(parseConnectFilter("linked")).toBe("linked");
    expect(parseConnectFilter("bogus")).toBe("all");
    expect(parseConnectFilter(null)).toBe("all");

    navSearch.value = "filter=review";
    try {
      vi.spyOn(shared, "useResource").mockReturnValue({
        data: {
          editors: [{ id: 1, name: "Nia", is_active: true }],
          products: [],
          targets: [
            { scope: "ad", id: 1, name: "Review Only Ad", path: "C / S / 1", links: [], inherited: [] },
            {
              scope: "ad",
              id: 2,
              name: "Linked Hidden Ad",
              path: "C / S / 2",
              links: [{ id: 9, editor_id: 1, product_id: null, role: "hook" }],
              inherited: [],
            },
          ],
          suggestions: new Map(),
        },
        error: undefined,
        notice: null,
        reload: vi.fn(),
      });
      const html = renderToStaticMarkup(createElement(Connect, { base: "/api/workspaces/7" }));
      expect(html).toContain("Review Only Ad");
      expect(html).not.toContain("Linked Hidden Ad");
    } finally {
      navSearch.value = "";
    }
  });

  it("restores ModalDialog focus to opener and guards busy create/invite buttons", () => {
    const tabsSource = readFileSync(new URL("./section-tabs.tsx", import.meta.url), "utf8");
    expect(tabsSource).toContain("onOpenAutoFocus");
    expect(tabsSource).toContain("onCloseAutoFocus");
    expect(tabsSource).toContain("opener.isConnected");
    expect(tabsSource).toContain("opener.focus()");

    const catalogSource = readFileSync(new URL("./catalog.tsx", import.meta.url), "utf8");
    expect(catalogSource).toContain("disabled={action.busy} onClick={openCreate}");
    expect(catalogSource).toContain("disabled={!!link || action.busy}");
  });

  it("uses inline confirmation instead of browser confirm dialogs", () => {
    for (const file of ["./connect.tsx", "./catalog.tsx", "./join-code.tsx", "./setup.tsx"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source, file).not.toMatch(/\bconfirm\(/);
    }
  });
});

describe("management screens QA fixes", () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

  it("draws an inset, decorative chevron over a native select", () => {
    const html = renderToStaticMarkup(
      createElement(NativeSelect, { "aria-label": "Scope", className: "px-2", defaultValue: "a" }),
    );
    expect(html).toContain('aria-label="Scope"');
    expect(html).toContain("appearance-none");
    expect(html).toContain("pr-8");
    expect(html).toContain("forced-colors:appearance-auto");
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(html).toContain("pointer-events-none absolute right-3 top-1/2");
  });

  it("uses the wrapper for every select on Briefs and the management screens", () => {
    const files = ["./catalog.tsx", "./connect.tsx", "./setup.tsx", "../_briefs/board.tsx", "../_briefs/forms.tsx"];
    for (const file of files) expect(read(file), file).not.toContain("<select");
  });

  it("returns focus to the matching trigger once after a cancel", () => {
    const focusReturn = createFocusReturn();
    const trigger = { focus: vi.fn() };
    const other = { focus: vi.fn() };
    focusReturn.trigger("unlink:1")(trigger);
    expect(trigger.focus).not.toHaveBeenCalled();
    focusReturn.cancel("unlink:1");
    focusReturn.trigger("unlink:2")(other);
    focusReturn.trigger("unlink:1")(null);
    focusReturn.trigger("unlink:1")(trigger);
    focusReturn.trigger("unlink:1")(trigger);
    expect(other.focus).not.toHaveBeenCalled();
    expect(trigger.focus).toHaveBeenCalledTimes(1);
  });

  it("wires focus into every inline confirmation", () => {
    const expected = {
      "./connect.tsx": ["unlink"],
      "./catalog.tsx": ["archive", "revoke"],
      "./join-code.tsx": ["rotate", "disable"],
    };
    for (const [file, keys] of Object.entries(expected)) {
      const source = read(file);
      expect(source, file).toContain("autoFocus");
      for (const key of keys) {
        expect(source, key).toMatch(new RegExp(`focusReturn\\.trigger\\("${key}`));
        expect(source, key).toMatch(new RegExp(`focusReturn\\.cancel\\("${key}`));
      }
    }
  });

  it("serializes editor_spend_currency as an uppercase string or null in settingsPatch", () => {
    const form = new FormData();
    form.set("editor_count_estimate", "5");
    form.set("monthly_editor_spend", "4500.5");
    form.set("editor_spend_currency", "inr");
    const original = {
      editor_count_estimate: null,
      monthly_editor_spend: null,
      editor_spend_currency: null,
    };
    expect(settingsPatch(form, original)).toEqual({
      editor_count_estimate: 5,
      monthly_editor_spend: 4500.5,
      editor_spend_currency: "INR",
    });

    const cleared = new FormData();
    cleared.set("editor_count_estimate", "");
    cleared.set("monthly_editor_spend", "");
    cleared.set("editor_spend_currency", "");
    expect(
      settingsPatch(cleared, {
        editor_count_estimate: 5,
        monthly_editor_spend: 4500.5,
        editor_spend_currency: "INR",
      }),
    ).toEqual({
      editor_count_estimate: null,
      monthly_editor_spend: null,
      editor_spend_currency: null,
    });
  });

  it("deep-links Setup tabs from ?tab= (scoring, csv, integrations) and formats editor_spend_currency errors cleanly", () => {
    expect(resolveSettingsTab("scoring")).toBe("scoring");
    expect(resolveSettingsTab("csv")).toBe("csv");
    expect(resolveSettingsTab("integrations")).toBe("accounts");
    expect(resolveSettingsTab("accounts")).toBe("accounts");
    expect(resolveSettingsTab(null)).toBe("accounts");

    vi.spyOn(shared, "useResource").mockReturnValue({
      data: { connections: [], settings: undefined },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    try {
      navSearch.value = "tab=scoring";
      const scoringHtml = renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
      expect(scoringHtml).toMatch(/id="settings-tab-scoring"[^>]*aria-selected="true"/);

      navSearch.value = "tab=csv";
      const csvHtml = renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
      expect(csvHtml).toMatch(/id="settings-tab-csv"[^>]*aria-selected="true"/);

      navSearch.value = "tab=integrations";
      const integrationsHtml = renderToStaticMarkup(createElement(Setup, { workspace: 7, base: "/api/workspaces/7" }));
      expect(integrationsHtml).toMatch(/id="settings-tab-accounts"[^>]*aria-selected="true"/);
    } finally {
      navSearch.value = "";
    }

    expect(
      problem(422, {
        message: "Some values are not allowed together.",
        issues: [{ path: "editor_spend_currency", message: "Choose the currency of the monthly editor spend." }],
      }),
    ).toBe("Choose the currency for your monthly editor spend.");
  });
});
