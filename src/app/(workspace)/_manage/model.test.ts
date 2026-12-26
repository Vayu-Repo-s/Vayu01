import { afterEach, expect, it, vi } from "vitest";
import {
  approval,
  catalogBody,
  classifySummary,
  CSV_MAX_BYTES,
  CSV_TOO_LARGE_MESSAGE,
  csvFileError,
  linkBody,
  linkLabel,
  productIdField,
  settingsPatch,
  connectionBody,
  inviteBody,
  inviteUrl,
  inviteStatus,
  problem,
  retryWaitSeconds,
  syncBannerStale,
  syncCoverage,
  updatedWorkspaceId,
  waitLabel,
  workspaceIdFromBase,
} from "./model";
import { api } from "./shared";

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
}
it("sends trimmed profile fields and clears optional values", () => {
  expect(
    catalogBody(form({ display_name: " Nia ", level: "intern", avatar_url: "", notes: " " }), "editors"),
  ).toEqual({ display_name: "Nia", level: "intern", avatar_url: null, weekly_output_target: null, notes: null });
});
it("clears product overrides and retains numeric values", () => {
  expect(catalogBody(form({ name: "A", target_roas: "3.2", breakeven_roas: "" }), "products")).toEqual({
    name: "A",
    target_roas: 3.2,
    breakeven_roas: null,
  });
});
it("patches only edited numeric settings including zero", () => {
  expect(
    settingsPatch(form({ w_ops_revisions: "0", target_roas: "2", target_cpa: "", unexpected: "42" }), {
      w_ops_revisions: 0.1,
      target_roas: 2,
      target_cpa: 10,
    }),
  ).toEqual({ w_ops_revisions: 0, target_cpa: null });
});
it("keeps saved tokens on account edits", () => {
  expect(connectionBody(form({ ad_account_id: "123", access_token: " " }), 3)).toEqual({
    ad_account_id: "123",
    workspace_id: 3,
  });
});
it("reserves admin invitations for owners and never links an admin profile", () => {
  const fields = form({ email: "a@example.org", role: "admin", editor_id: "4" });
  expect(inviteBody(fields, true)).toEqual({ email: "a@example.org", role: "admin" });
  expect(inviteBody(fields, false)).toEqual({ email: "a@example.org", role: "editor", editor_id: 4 });
});
it("only builds same-origin links from a one-time invite fragment path", () => {
  const path = "/invite#token=" + "x".repeat(43);
  expect(inviteUrl("https://app.example.org", path)).toBe("https://app.example.org" + path);
  for (const invalid of [
    "//other.org" + path,
    path + "&next=bad",
    "/invite?token=" + "x".repeat(43),
    "/invite#token=bad",
  ])
    expect(() => inviteUrl("https://app.example.org", invalid)).toThrow();
});
it("rejects CSV files larger than 9 MB before upload", () => {
  expect(csvFileError(new File([new Uint8Array(CSV_MAX_BYTES)], "ok.csv"))).toBeNull();
  const tooLarge = new File([new Uint8Array(1)], "big.csv");
  Object.defineProperty(tooLarge, "size", { value: CSV_MAX_BYTES + 1 });
  expect(csvFileError(tooLarge)).toBe(CSV_TOO_LARGE_MESSAGE);
  expect(csvFileError(null)).toBeNull();
});
it("shows a friendly message for throttled avatar uploads (429)", () => {
  expect(
    problem(429, { code: "throttled", reason: "avatar_upload_throttled" }, false, { retryAfter: "120" }),
  ).toBe("Too many photo uploads. Try again in 2 minutes.");
  expect(problem(429, { code: "throttled", reason: "avatar_upload_throttled" })).toBe(
    "Too many photo uploads. Wait a few minutes and retry.",
  );
  // Meta rate limits keep their existing copy.
  expect(problem(429, { code: "throttled" }, false, { retryAfter: "60" })).toBe(
    "Paused by Meta's rate limit. Try again in 1 minute.",
  );
});
it("only pending invites allow revocation", () => {
  const invite = {
    id: 1,
    email: "a@example.org",
    editor_id: null,
    role: "editor",
    accepted_at: null,
    revoked_at: null,
    expires_at: "2027-01-01",
  };
  expect(inviteStatus(invite, 0)).toBe("Pending");
  expect(inviteStatus(invite, Date.parse(invite.expires_at))).toBe("Expired");
  expect(inviteStatus({ ...invite, accepted_at: "2026-01-01" }, 0)).toBe("Accepted");
  expect(inviteStatus({ ...invite, revoked_at: "2026-01-01" }, 0)).toBe("Revoked");
});
it("requires an explicit matching approval payload", () => {
  const target = { scope: "ad" as const, id: 7, name: "Campaign video" };
  const approve = {
    target: { scope: target.scope, id: 7 },
    editor_id: 2,
    product_id: 3,
    role: "hook" as const,
  };
  expect(approval({ target, approve })).toEqual(approve);
  expect(approval({ target, approve: null })).toBeNull();
  expect(approval(undefined)).toBeNull();
  expect(approval({ target: { ...target, id: 8 }, approve })).toBeNull();
});
it("surfaces field issues and CSV errors but suppresses credential responses", () => {
  expect(problem(422, { issues: [{ path: "target_roas", message: "below break-even" }] })).toContain(
    "target roas below break-even",
  );
  const weightError = problem(422, {
    message: "Invalid settings.",
    issues: [
      {
        path: "creative_weight+operations_weight+volume_weight",
        message:
          "creative_weight, operations_weight and volume_weight must add up to 1 (they add up to 0.900).",
      },
    ],
  });
  expect(weightError).toContain("Creative, Operations and Output Volume weights must add up to 1 (they add up to 0.900).");
  expect(weightError).not.toMatch(/creative_weight|operations_weight|volume_weight|\+/);
  expect(problem(422, { errors: ["Missing Ad ID"] })).toContain("Missing Ad ID");
  expect(problem(400, { message: "private input" }, true)).not.toContain("private input");
  expect(problem(429)).toBe("Sync is temporarily limited. Wait a few minutes and retry.");
});

it("patches only changed win settings, retaining enum strings and integer gates", () => {
  const original = {
    win_rule: "roas",
    win_unit_mode: "unique_video_id",
    min_purchases_for_win: null,
    min_impressions_hook: 1,
    min_spend_qualified: 0,
  };
  const patch = settingsPatch(
    form({
      win_rule: "min_purchases",
      win_unit_mode: "ad_id",
      min_purchases_for_win: "4",
      min_impressions_hook: "0",
      min_spend_qualified: "0",
    }),
    original,
  );
  expect(patch).toEqual({
    win_rule: "min_purchases",
    win_unit_mode: "ad_id",
    min_purchases_for_win: 4,
    min_impressions_hook: 0,
  });
  expect(
    settingsPatch(form({ win_rule: "cpa", min_purchases_for_win: "" }), { ...original, ...patch }),
  ).toEqual({ win_rule: "cpa", min_purchases_for_win: null });
  expect(settingsPatch(form({ win_rule: "roas", min_purchases_for_win: "" }), original)).toEqual({});
});

it("omits untouched profile fields and supports clearing private notes", () => {
  const original = {
    id: 2,
    user_id: null,
    is_active: true,
    display_name: "Nia",
    level: "editor",
    avatar_url: null,
    notes: "Prior",
    weekly_output_target: 8,
  };
  const fields = form({
    display_name: "Nia",
    level: "editor",
    avatar_url: "",
    weekly_output_target: "8",
    notes: "Prior",
  });
  expect(catalogBody(fields, "editors", original)).toEqual({});
  fields.set("notes", "");
  expect(catalogBody(fields, "editors", original)).toEqual({ notes: null });
  fields.set("notes", "Prior");
  fields.set("weekly_output_target", "");
  expect(catalogBody(fields, "editors", original)).toEqual({ weekly_output_target: null });
});
it("only patches changed product overrides", () => {
  const original = { id: 4, is_active: true, name: "One", target_roas: 3, breakeven_roas: 2 };
  const fields = form({ name: "One", target_roas: "3.00", breakeven_roas: "2" });
  expect(catalogBody(fields, "products", original)).toEqual({});
  fields.set("target_roas", "");
  expect(catalogBody(fields, "products", original)).toEqual({ target_roas: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("tells the user how long the sync cooldown lasts", () => {
  const now = Date.parse("2026-12-21T10:00:00Z");
  const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
  expect(problem(429, { retry_at: at(240) }, false, { now })).toBe("Sync is temporarily limited. Try again in 4 minutes.");
  expect(problem(429, { retry_at: at(61) }, false, { now })).toContain("in 1 minute 1 second.");
  expect(problem(429, { retry_at: at(60) }, false, { now })).toContain("in 1 minute.");
  expect(problem(429, { retry_at: at(45) }, false, { now })).toContain("in 45 seconds.");
  expect(problem(429, { retry_at: at(0) }, false, { now })).toContain("in 1 second.");
  expect(problem(429, { retry_at: at(-30) }, false, { now })).toContain("in 1 second.");
  // The header is relative to the server's clock, so it wins over retry_at.
  expect(problem(429, { retry_at: at(600) }, false, { retryAfter: "90", now })).toContain("in 1 minute 30 seconds.");
  for (const retryAfter of ["", "0", "-5", "soon", "1.5"])
    expect(problem(429, undefined, false, { retryAfter, now })).toContain("Wait a few minutes");
  expect(problem(429, { retry_at: "not a date" }, false, { now })).toContain("Wait a few minutes");
  expect(retryWaitSeconds({ retryAfter: " 30 ", now })).toBe(30);
  expect(waitLabel(3600)).toBe("60 minutes");
});

it("reads Retry-After from a 429 response and falls back without it", async () => {
  const body = { error: { code: "cooldown", message: "Sync now can run once every 5 minutes." } };
  const respond = (headers: Record<string, string>) =>
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status: 429, headers })));
  respond({ "Retry-After": "180" });
  await expect(api("/api/meta/sync", "POST", { connection_id: 1 })).rejects.toThrow(
    "Sync is temporarily limited. Try again in 3 minutes.",
  );
  respond({});
  await expect(api("/api/meta/sync", "POST", { connection_id: 1 })).rejects.toThrow("Wait a few minutes and retry.");
});

it("words a Meta throttle as a pause that needs a manual retry", () => {
  const now = Date.parse("2026-12-21T10:00:00Z");
  const retry_at = new Date(now + 300_000).toISOString();
  expect(problem(429, { code: "throttled", retry_at }, false, { now })).toBe(
    "Paused by Meta's rate limit. Try again in 5 minutes.",
  );
  expect(problem(429, { code: "throttled" }, false, { now })).toBe(
    "Paused by Meta's rate limit. Wait a few minutes and retry.",
  );
  expect(problem(429, { code: "cooldown", retry_at }, false, { now })).toMatch(/^Sync is temporarily limited/);
  expect(problem(429, { code: "throttled", message: "syncing resumes automatically" })).not.toMatch(/automatically/);
});

it("clears the Sync started banner once a newer reload shows the connection finished", () => {
  const syncing = { connections: [{ id: 1, status: "syncing" }] };
  const started = { id: 1, baseline: { connections: [{ id: 1, status: "active" }] } };
  expect(syncBannerStale({ started, data: undefined })).toBe(false);
  // The data on screen when the button was clicked is not evidence of anything.
  expect(syncBannerStale({ started, data: started.baseline })).toBe(false);
  expect(syncBannerStale({ started, data: syncing })).toBe(false);
  for (const status of ["active", "ok", "delayed", "error"])
    expect(syncBannerStale({ started, data: { connections: [{ id: 1, status }] } })).toBe(true);
  expect(syncBannerStale({ started, data: { connections: [{ id: 2, status: "syncing" }] } })).toBe(true);
});

const target = { scope: "ad_set" as const, id: 12 };

it("sends the editor alone (product_id null) when the Workspace default option stays selected", () => {
  expect(linkBody({ fields: form({ editor_id: "5", product_id: "", role: "full" }), target })).toEqual({
    target,
    editor_id: 5,
    product_id: null,
    role: "full",
  });
  // A form without the field at all is also no product.
  expect(linkBody({ fields: form({ editor_id: "5", role: "hook" }), target }).product_id).toBeNull();
  expect(linkBody({ fields: form({ editor_id: "5", product_id: "9", role: "hook" }), target }).product_id).toBe(9);
  for (const raw of ["", "  ", "0", "-3", "abc", "1.5"]) expect(productIdField(raw)).toBeNull();
  expect(productIdField(null)).toBeNull();
});

it("labels a link without a product as Workspace default, never #null", () => {
  const editors = [{ id: 5, name: "Manish" }];
  const products = [{ id: 9, name: "Glow Serum" }];
  const label = (product_id: number | null) => linkLabel({ link: { editor_id: 5, product_id, role: "full" }, editors, products });
  expect(label(null)).toBe("Manish · Workspace default · Full video");
  expect(label(9)).toBe("Manish · Glow Serum · Full video");
  expect(label(404)).toBe("Manish · Product #404 · Full video");
  expect(linkLabel({ link: { editor_id: 8, product_id: null, role: "cta" }, editors: undefined, products: undefined })).toBe(
    "#8 · Workspace default · CTA",
  );
  expect(label(null)).not.toContain("null");
});

it("approves a suggestion that has no product", () => {
  const named = { scope: "ad" as const, id: 1, name: "Manish_Hook" };
  const body = { target: { scope: "ad" as const, id: 1 }, editor_id: 5, product_id: null, role: "hook" as const };
  expect(approval({ target: named, approve: body })).toEqual(body);
});

it("summarises a classify run", () => {
  expect(classifySummary({ classified: 9, auto_linked: 6, review: 2, unmatched: 1, errors: 0, skipped: 4, remaining: 0 })).toBe(
    "Auto-linked 6 ad sets · 2 for review · 1 unmatched",
  );
  expect(classifySummary({ auto_linked: 1, review: 0, unmatched: 0, errors: 0, remaining: 0 })).toBe(
    "Auto-linked 1 ad set · 0 for review · 0 unmatched",
  );
  expect(classifySummary({ auto_linked: 200, review: 0, unmatched: 0, errors: 3, remaining: 41 })).toBe(
    "Auto-linked 200 ad sets · 0 for review · 0 unmatched · 3 failed (retried next run) · 41 more to classify — run it again.",
  );
  for (const bad of [null, "ok", {}, { auto_linked: "6" }]) expect(classifySummary(bad)).toBe("Classification finished.");
});

it("POST /classify-ad-sets: shows the 200 summary and the 503 message", async () => {
  const calls: { url: string; method?: string }[] = [];
  const respond = (status: number, body: unknown) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method });
        return Response.json(body, { status });
      }),
    );
  respond(200, { classified: 3, auto_linked: 2, review: 1, unmatched: 0, errors: 0, skipped: 0, remaining: 0 });
  expect(classifySummary(await api("/api/workspaces/7/classify-ad-sets", "POST"))).toBe(
    "Auto-linked 2 ad sets · 1 for review · 0 unmatched",
  );
  expect(calls).toEqual([{ url: "/api/workspaces/7/classify-ad-sets", method: "POST" }]);

  const message = "AI classification is not configured on this server (TYPESAFE_API_KEY is missing).";
  respond(503, { error: { code: "unavailable", message } });
  await expect(api("/api/workspaces/7/classify-ad-sets", "POST")).rejects.toThrow(message);
});

it("reads the workspace of a metrics_updated event whatever its payload", () => {
  const at = (detail: unknown) => updatedWorkspaceId(new CustomEvent("vayu:metrics-updated", { detail }));
  expect(at({ workspaceId: 7 })).toBe(7);
  expect(at({ workspaceId: 7, connection_id: 3, synced_at: "2026-12-21T10:00:00Z" })).toBe(7);
  for (const detail of [null, undefined, {}, { workspaceId: "7" }, "7"]) expect(at(detail)).toBeNull();
  expect(updatedWorkspaceId(new Event("vayu:metrics-updated"))).toBeNull();
  expect(workspaceIdFromBase("/api/workspaces/7")).toBe(7);
  for (const base of ["/api/workspaces/", "/api/workspaces/7/x", "/api/workspaces/abc", ""])
    expect(workspaceIdFromBase(base)).toBeNull();
});

it("builds CSV-only connection payloads without token fields and preserves API mode", () => {
  expect(
    connectionBody(
      form({
        ad_account_id: " act_999 ",
        display_name: " Pilot Brand ",
        currency: " INR ",
        access_token: "should-never-be-sent-in-csv-only-mode",
      }),
      7,
      "csv_only",
    ),
  ).toEqual({
    workspace_id: 7,
    ad_account_id: "act_999",
    display_name: "Pilot Brand",
    currency: "INR",
    mode: "csv_only",
  });

  expect(
    connectionBody(
      form({
        ad_account_id: "act_999",
        display_name: "Own Brand",
        access_token: "EAA12345678901234567890",
      }),
      7,
      "api",
    ),
  ).toEqual({
    workspace_id: 7,
    ad_account_id: "act_999",
    display_name: "Own Brand",
    mode: "api",
    access_token: "EAA12345678901234567890",
  });
});

it("surfaces actionable CSV-only conflicts and validation errors without leaking token requests", async () => {
  const respond = (status: number, body: unknown) =>
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));

  // 409 api_account_exists on CSV-only create
  respond(409, {
    error: {
      code: "conflict",
      reason: "api_account_exists",
      message: "This ad account already has a saved access token. You can import a CSV into it as it is.",
    },
  });
  await expect(
    api("/api/meta/connections", "POST", { workspace_id: 7, ad_account_id: "act_1", mode: "csv_only" }),
  ).rejects.toThrow("This ad account already has a saved access token. You can import a CSV into it as it is.");

  // 400 validation issues on tokenless CSV-only create are surfaced
  respond(400, {
    error: {
      code: "invalid_request",
      message: "Invalid request.",
      issues: [{ path: "ad_account_id", message: 'must look like "act_1234567890"' }],
    },
  });
  await expect(
    api("/api/meta/connections", "POST", { workspace_id: 7, ad_account_id: "bad", mode: "csv_only" }),
  ).rejects.toThrow('ad account id must look like "act_1234567890"');

  // 400 validation on API token submit still suppresses raw message
  respond(400, { error: { code: "invalid_request", message: "token-secret-123" } });
  await expect(
    api("/api/meta/connections", "POST", {
      workspace_id: 7,
      ad_account_id: "act_1",
      mode: "api",
      access_token: "token-secret-1234567890",
    }),
  ).rejects.toThrow("Could not save the account. Check the account ID, currency and access token.");

  // 409 wrong_ad_account on CSV import
  respond(409, {
    error: {
      code: "conflict",
      reason: "wrong_ad_account",
      message:
        "This file has ads that belong to another ad account in this workspace. Choose that account, or export the right one.",
    },
  });
  await expect(api("/api/meta/import-csv", "POST", new FormData())).rejects.toThrow(
    "This file has ads that belong to another ad account in this workspace. Choose that account, or export the right one.",
  );

  // 422 moved/conflicting rows with >6 errors
  respond(422, {
    error: {
      code: "unprocessable",
      message: "The CSV doesn't match the ads already saved for this account.",
      errors: ["Row 1", "Row 2", "Row 3", "Row 4", "Row 5", "Row 6", "Row 7"],
    },
  });
  await expect(api("/api/meta/import-csv", "POST", new FormData())).rejects.toThrow(
    "The CSV doesn't match the ads already saved for this account. Row 1 Row 2 Row 3 Row 4 Row 5 Row 6 (+1 more)",
  );

  // 422 csv_only on sync / test
  respond(422, {
    error: {
      code: "unprocessable",
      reason: "csv_only",
      message: "This ad account is CSV-only. Import a CSV, or add an access token to use the Meta API.",
    },
  });
  await expect(api("/api/meta/sync", "POST", { connection_id: 1, workspace_id: 7 })).rejects.toThrow(
    "This ad account is CSV-only. Import a CSV, or add an access token to use the Meta API.",
  );
});

it("patches only changed history and describes invalid windows", () => {
  const original = { meta_sync_days: 7 };
  expect(settingsPatch(form({ meta_sync_days: "7" }), original)).toEqual({});
  expect(settingsPatch(form({ meta_sync_days: "365" }), original)).toEqual({ meta_sync_days: 365 });
  expect(problem(422, { issues: [{ path: "meta_sync_days", message: "invalid" }] })).toContain("1 to 365");
});

it("offers continuation for partial history and keeps daily updates neutral", () => {
  const account = { synced_days_count: 7, pending_backfill_days: 23, status: "ok" };
  expect(syncCoverage(undefined, account)).toBeNull();
  expect(syncCoverage(30, account)).toEqual({
    text: "Synced 7 of 30 days · 23 days ready to sync", continueSync: true,
  });
  expect(syncCoverage(30, { ...account, status: "syncing" })?.continueSync).toBe(false);
  expect(syncCoverage(8, { ...account, pending_backfill_days: 1 })).toEqual({
    text: "Synced 7 of 8 days · 1 day ready to sync", continueSync: false,
  });
  expect(syncCoverage(7, { ...account, pending_backfill_days: 0 })?.text).toBe("Synced 7 of 7 days");
});
