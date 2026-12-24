import { readdirSync } from "node:fs";
import path from "node:path";
import type { CaptureResult } from "posthog-js";
import type { EventMessage } from "posthog-node";
import { describe, expect, it } from "vitest";
import {
  monitoringProperties,
  parsePostHogConfig,
  redactBrowserEvent,
  REDACTED_MESSAGE,
  redactServerEvent,
  safeErrorType,
  safeRoutePath,
  STATIC_ROUTE_SEGMENTS,
} from "./posthog-redact";

const TOKEN = `phc_${"a".repeat(43)}`;
const ID = "0192f0c4-7e1a-7c3b-9d2e-1a2b3c4d5e6f";
const EVENT_ID = "0192f0c4-7e1a-7c3b-9d2e-ffffffffffff";

/** One of each kind of value that must never leave the app. */
const SECRETS = {
  meta: `EAA${"B".repeat(60)}`,
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
  invite: "i".repeat(43),
  email: "person@client.example",
  money: "987654.32",
  cookie: "sb-ref-auth-token=abc",
};

const frame = (filename: string, extra: Record<string, unknown> = {}) => ({
  platform: "web:javascript",
  filename,
  function: "render",
  lineno: 10,
  colno: 4,
  in_app: true,
  ...extra,
});

const hostileProperties = (filename: string) => ({
  $exception_list: [
    {
      type: "TypeError",
      value: `spend ${SECRETS.money} for ${SECRETS.email} token=${SECRETS.invite} ${SECRETS.meta}`,
      mechanism: { handled: false, type: "onerror", synthetic: false, data: { cookie: SECRETS.cookie } },
      stacktrace: {
        type: "raw",
        frames: [
          frame(filename, {
            context_line: `const token = "${SECRETS.meta}"`,
            pre_context: [SECRETS.email],
            post_context: [SECRETS.money],
            vars: { roas: SECRETS.money },
            abs_path: `https://app.example.com/invite#token=${SECRETS.invite}`,
          }),
          frame(`https://app.example.com/invite?token=${SECRETS.invite}`),
          frame(`/Users/${SECRETS.email}/secret.ts`, { function: SECRETS.jwt }),
        ],
      },
      extra: SECRETS.jwt,
    },
  ],
  $exception_level: "error",
  // SDK context
  $current_url: `https://app.example.com/invite#token=${SECRETS.invite}`,
  $referrer: `https://mail.example/?q=${SECRETS.email}`,
  $session_id: ID,
  $window_id: ID,
  $user_id: SECRETS.email,
  $ip: "203.0.113.9",
  $groups: { workspace: "12" },
  $set: { email: SECRETS.email },
  // caller context
  headers: { cookie: SECRETS.cookie, authorization: SECRETS.jwt },
  body: { access_token: SECRETS.meta },
  spend: SECRETS.money,
  revenue: SECRETS.money,
  roas: SECRETS.money,
  cpa: SECRETS.money,
  currency: "INR",
  workspace_id: 12,
  editor_id: 7,
});

const browserEvent = (properties: Record<string, unknown> = {}, overrides: Partial<CaptureResult> = {}): CaptureResult => ({
  uuid: EVENT_ID,
  event: "$exception",
  properties: {
    ...hostileProperties(`https://app.example.com/_next/static/chunks/app-1a2b.js?dpl=${SECRETS.invite}`),
    token: TOKEN,
    distinct_id: ID,
    $lib: "web",
    $lib_version: "1.467.8",
    $pathname: "/team/42",
    ...properties,
  },
  $set: { email: SECRETS.email },
  $set_once: { email: SECRETS.email },
  ...overrides,
});

const serverEvent = (properties: Record<string, unknown> = {}, overrides: Partial<EventMessage> = {}): EventMessage => ({
  distinctId: ID,
  event: "$exception",
  properties: { ...hostileProperties("/var/task/.next/server/chunks/ssr/page.js"), ...properties },
  groups: { workspace: "12" },
  uuid: EVENT_ID,
  ...overrides,
});

function expectNothingLeaked(event: unknown) {
  const text = JSON.stringify(event);
  for (const [name, secret] of Object.entries(SECRETS)) expect(text, name).not.toContain(secret);
  for (const word of ["spend", "revenue", "roas", "cpa", "currency", "INR", "cookie", "authorization", "context_line", "vars", "$set", "$groups", "$session_id", "$current_url", "$referrer", "203.0.113.9", "workspace_id", "editor_id"]) {
    expect(text, word).not.toContain(word);
  }
}

describe("redactBrowserEvent", () => {
  it("rebuilds the event from the allowlist: exactly this and nothing else", () => {
    const safe = redactBrowserEvent(browserEvent({ error_code: "browser_segment_error", app_env: "production", app_release: "a1b2c3d" }));
    expectNothingLeaked(safe);
    expect(safe).toEqual({
      uuid: EVENT_ID,
      event: "$exception",
      properties: {
        token: TOKEN,
        distinct_id: ID,
        $exception_list: [
          {
            type: "TypeError",
            value: REDACTED_MESSAGE,
            mechanism: { handled: false, type: "generic", synthetic: false },
            stacktrace: {
              type: "raw",
              frames: [
                { platform: "web:javascript", filename: "_next/static/chunks/app-1a2b.js", function: "render", lineno: 10, colno: 4, in_app: true },
                { platform: "web:javascript", filename: "[unknown]", function: "render", lineno: 10, colno: 4, in_app: false },
                { platform: "web:javascript", filename: "[unknown]", function: "?", lineno: 10, colno: 4, in_app: false },
              ],
            },
          },
        ],
        $exception_level: "error",
        error_code: "browser_segment_error",
        route: "/team/[id]",
        app_env: "production",
        app_release: "a1b2c3d",
        $process_person_profile: false,
        $geoip_disable: true,
        $lib: "web",
        $lib_version: "1.467.8",
      },
    });
  });

  it.each(["$pageview", "$autocapture", "$identify", "$snapshot", "$set", "custom"])("drops a %s event", (event) => {
    expect(redactBrowserEvent(browserEvent({}, { event }))).toBeNull();
  });

  it.each([
    ["no event", null],
    ["no exception list", browserEvent({ $exception_list: undefined })],
    ["an empty exception list", browserEvent({ $exception_list: [] })],
    ["a personal API key as token", browserEvent({ token: `phx_${"a".repeat(43)}` })],
    ["no token", browserEvent({ token: undefined })],
    ["an identified user", browserEvent({ distinct_id: SECRETS.email })],
    ["no distinct id", browserEvent({ distinct_id: undefined })],
  ])("drops an event with %s", (_label, event) => {
    expect(redactBrowserEvent(event)).toBeNull();
  });

  it("drops an event it can't read instead of throwing", () => {
    const properties = new Proxy({}, { get: () => { throw new Error("no"); } });
    expect(redactBrowserEvent({ uuid: EVENT_ID, event: "$exception", properties })).toBeNull();
  });

  it("ignores codes, fingerprints and metadata outside the allowlist", () => {
    const safe = redactBrowserEvent(
      browserEvent({
        error_code: SECRETS.email,
        $exception_fingerprint: SECRETS.email,
        $exception_level: SECRETS.email,
        app_env: SECRETS.email,
        app_release: SECRETS.email,
        route_type: SECRETS.email,
        $lib_version: SECRETS.email,
      }),
    );
    expectNothingLeaked(safe);
    expect(safe?.properties).toMatchObject({ error_code: "browser_unhandled", $exception_level: "error" });
    for (const key of ["$exception_fingerprint", "app_env", "app_release", "route_type", "$lib_version"]) {
      expect(safe?.properties).not.toHaveProperty(key);
    }
  });

  it("keeps a fixed fingerprint, and React's error number", () => {
    const safe = redactBrowserEvent(
      browserEvent({
        error_code: "browser_global_error",
        $exception_fingerprint: "vayu:browser_global_error",
        $exception_list: [{ type: "Error", value: `Minified React error #418; visit https://react.dev/errors/418?args[]=${SECRETS.email}` }],
      }),
    );
    expectNothingLeaked(safe);
    expect(safe?.properties).toMatchObject({
      $exception_fingerprint: "vayu:browser_global_error",
      $exception_list: [{ value: "Minified React error #418" }],
    });
  });

  it("caps the number of exceptions and frames, keeping the newest calls", () => {
    const frames = Array.from({ length: 80 }, (_, i) => frame("/_next/static/a.js", { lineno: i }));
    const list = Array.from({ length: 9 }, () => ({ type: "Error", value: "x", stacktrace: { type: "raw", frames } }));
    const kept: unknown = redactBrowserEvent(browserEvent({ $exception_list: list }))?.properties.$exception_list;
    expect(kept).toHaveLength(5);
    expect(kept).toMatchObject({ 0: { stacktrace: { frames: { length: 50, 49: { lineno: 79 } } } } });
  });
});

describe("redactServerEvent", () => {
  it("rebuilds the event from the allowlist: exactly this and nothing else", () => {
    const safe = redactServerEvent(
      serverEvent({ error_code: "sync_failed", route: "/api/workspaces/12/editors/7?token=x", route_type: "route", $pathname: "/team/42" }),
    );
    expectNothingLeaked(safe);
    expect(Object.keys(safe ?? {}).sort()).toEqual(["disableGeoip", "distinctId", "event", "options", "properties", "uuid"]);
    expect(Object.keys(safe?.properties ?? {}).sort()).toEqual([
      "$exception_level", "$exception_list", "$geoip_disable", "$process_person_profile", "error_code", "route", "route_type",
    ]);
    expect(safe).toMatchObject({
      distinctId: ID,
      disableGeoip: true,
      options: { process_person_profile: false },
      properties: {
        error_code: "sync_failed",
        route: "/api/workspaces/[id]/editors/[id]",
        $exception_list: [{ stacktrace: { frames: [{ filename: ".next/server/chunks/ssr/page.js" }, { filename: "[unknown]" }, { filename: "[unknown]" }] } }],
      },
    });
  });

  it.each([
    ["no event", null],
    ["another event", serverEvent({}, { event: "$identify" })],
    ["a distinct id a caller chose", serverEvent({}, { distinctId: SECRETS.email })],
    ["no exception list", serverEvent({ $exception_list: "x" })],
  ])("drops %s", (_label, event) => {
    expect(redactServerEvent(event)).toBeNull();
  });
});

describe("safeRoutePath", () => {
  it.each([
    ["/api/workspaces/12/editors/7?spend=1#x", "/api/workspaces/[id]/editors/[id]"],
    ["/api/workspaces/[workspaceId]/editors/[editorId]/route", "/api/workspaces/[id]/editors/[id]"],
    ["/(workspace)/team/[editorId]/page", "/team/[id]"],
    [`/invite/${SECRETS.invite}`, "/invite/[id]"],
    ["/assign?filter=review", "/assign"],
    ["/connect-ad?filter=review", "/connect-ad"], // still redirects to /assign
    ["/constructor/__proto__", "/[id]/[id]"],
    ["", "/"],
  ])("%s → %s", (input, expected) => expect(safeRoutePath(input)).toBe(expected));

  it("knows every static segment of src/app", () => {
    const files = readdirSync(path.join(process.cwd(), "src/app"), { recursive: true, encoding: "utf8" });
    const segments = files
      .filter((file) => /(?:^|\/)(?:page\.tsx|route\.ts)$/.test(file))
      .flatMap((file) => file.split("/").slice(0, -1))
      .filter((segment) => !/^[[(_]/.test(segment));
    expect([...new Set(segments)].filter((segment) => !STATIC_ROUTE_SEGMENTS.has(segment))).toEqual([]);
  });
});

describe("safeErrorType and monitoringProperties", () => {
  it("keeps a class name and nothing else", () => {
    expect(safeErrorType("StoreError")).toBe("StoreError");
    for (const bad of ["person@client.example", "spend 12", "EAABBBBBBBBBBBBBError", "", null, 7]) expect(safeErrorType(bad)).toBe("Error");
  });

  it("copies only the known fields of the context", () => {
    const context = { code: "sync_failed" as const, route: "/team/42", release: "not a sha", workspaceId: 12, spend: 5 };
    expect(monitoringProperties(context)).toEqual({ error_code: "sync_failed", route: "/team/[id]" });
  });
});

describe("parsePostHogConfig", () => {
  it("accepts the two cloud hosts exactly", () => {
    for (const host of ["https://us.i.posthog.com", "https://eu.i.posthog.com"]) {
      expect(parsePostHogConfig({ token: TOKEN, host })).toEqual({ token: TOKEN, host });
    }
  });

  it.each([
    ["no token", undefined, "https://eu.i.posthog.com"],
    ["an empty token", "", "https://eu.i.posthog.com"],
    ["a personal key", `phx_${"a".repeat(43)}`, "https://eu.i.posthog.com"],
    ["no host", TOKEN, undefined],
    ["an http host", TOKEN, "http://eu.i.posthog.com"],
    ["a trailing slash", TOKEN, "https://eu.i.posthog.com/"],
    ["a look-alike host", TOKEN, "https://eu.i.posthog.com.evil.example"],
    ["another host", TOKEN, "https://evil.example"],
  ])("is off with %s", (_label, token, host) => {
    expect(parsePostHogConfig({ token, host })).toBeNull();
  });
});
