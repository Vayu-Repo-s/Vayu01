import { readdirSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createFakeSupabase, ok, type FakeCall, type FakeClient } from "@/test/fake-supabase";
import { readJson, readOptionalJson } from "./http";
import { checkRequestOrigin, ORIGIN_EXEMPT_PATHS } from "./origin";

const updateSession = vi.hoisted(() => vi.fn(async () => new Response("session refreshed")));
vi.mock("@/lib/supabase/proxy", () => ({ updateSession }));

const clients = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => clients.user?.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => clients.admin?.client }));

const URL_ = "https://app.example.com/api/x";
const request = (headers: Record<string, string>, method = "POST") =>
  new Request(URL_, { method, headers: { host: "app.example.com", ...headers } });
const check = (headers: Record<string, string>, method?: string) => checkRequestOrigin(request(headers, method)).kind;

describe("checkRequestOrigin", () => {
  it.each(["GET", "HEAD", "OPTIONS"])("never refuses a %s", (method) => {
    expect(check({ "sec-fetch-site": "cross-site", origin: "https://evil.example" }, method)).toBe("allowed");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("refuses a cross-site or same-site %s", (method) => {
    expect(check({ "sec-fetch-site": "cross-site" }, method)).toBe("refused");
    // A sibling subdomain still gets Lax cookies.
    expect(check({ "sec-fetch-site": "same-site", origin: "https://www.example.com" }, method)).toBe("refused");
    expect(check({ "sec-fetch-site": "same-origin", origin: "https://app.example.com" }, method)).toBe("allowed");
  });

  it.each([
    ["the same host", "https://app.example.com", "allowed"],
    ["another site", "https://evil.example", "refused"],
    ["a sibling subdomain", "https://www.example.com", "refused"],
    ["a look-alike host", "https://app.example.com.evil.example", "refused"],
    ["another port", "https://app.example.com:8443", "refused"],
    ["an opaque origin", "null", "refused"],
    ["a malformed origin", "not a url", "refused"],
  ])("without Fetch Metadata, decides on Origin: %s", (_label, origin, expected) => {
    expect(check({ origin })).toBe(expected);
    expect(check({ origin, "sec-fetch-site": "none" })).toBe(expected);
  });

  it("allows a client that sends neither header (not a browser)", () => {
    expect(check({})).toBe("allowed");
  });

  it("compares with the host the browser used, behind a reverse proxy", () => {
    const proxied = { host: "internal:3000", "x-forwarded-host": "app.example.com" };
    expect(check({ ...proxied, origin: "https://app.example.com" })).toBe("allowed");
    expect(check({ ...proxied, origin: "https://internal:3000" })).toBe("refused");
  });
});

describe("JSON bodies", () => {
  const schema = z.strictObject({ a: z.number() });
  const post = (headers: Record<string, string>) => new Request(URL_, { method: "POST", body: '{"a":1}', headers });
  const status = async (result: Awaited<ReturnType<typeof readJson>>) => (result.kind === "error" ? result.response.status : 200);

  it.each([
    ["application/json", 200],
    ["Application/JSON; charset=utf-8", 200],
    // The three types a cross-site form or no-cors fetch can send without a preflight.
    ["text/plain", 415],
    ["application/x-www-form-urlencoded", 415],
    ["multipart/form-data; boundary=x", 415],
    ["text/plain; application/json", 415],
  ])("%s → %i", async (type, expected) => {
    expect(await status(await readJson(post({ "content-type": type }), schema))).toBe(expected);
    expect(await status(await readOptionalJson(post({ "content-type": type }), schema))).toBe(expected);
  });

  it("refuses a cross-site request before reading the body", async () => {
    for (const reader of [readJson, readOptionalJson]) {
      const cross = post({ "content-type": "application/json", "sec-fetch-site": "cross-site" });
      const result = await reader(cross, schema);
      expect(result.kind).toBe("error");
      if (result.kind === "error") {
        expect(result.response.status).toBe(403);
        expect(await result.response.json()).toMatchObject({ error: { code: "forbidden", reason: "cross_origin" } });
      }
      expect(cross.bodyUsed).toBe(false);
    }
  });
});

describe("proxy", () => {
  it("refuses a cross-site write before touching the session, and passes everything else on", async () => {
    const { proxy } = await import("@/proxy");
    const call = (method: string, site: string) =>
      proxy(new NextRequest(URL_, { method, headers: { "sec-fetch-site": site } }));
    const refused = await call("POST", "cross-site");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { reason: "cross_origin" } });
    expect(updateSession).not.toHaveBeenCalled();
    await call("POST", "same-origin");
    await call("GET", "cross-site"); // a link from another site
    expect(updateSession).toHaveBeenCalledTimes(2);
  });

  it("passes a signed webhook on without touching the session, and only that exact path", async () => {
    const { proxy } = await import("@/proxy");
    const call = (pathname: string) =>
      proxy(new NextRequest(`https://app.example.com${pathname}`, { method: "POST", headers: { "sec-fetch-site": "cross-site" } }));
    updateSession.mockClear();
    expect((await call("/api/billing/webhooks/dodo")).status).toBe(200);
    expect((await call("/api/billing/webhooks/dodo/x")).status).toBe(403);
    expect((await call("/api/billing/webhooks")).status).toBe(403);
    expect(updateSession).not.toHaveBeenCalled();
  });
});

/**
 * Handlers that skip the check: each authenticates its caller by a signature
 * instead, never by the session. Adding one needs a test like the last below.
 */
const EXEMPT_FILES: ReadonlySet<string> = new Set(["api/billing/webhooks/dodo/route.ts"]);

/**
 * Runs every exported write handler with a cross-site request from a signed-in
 * owner, so an unguarded handler fails even beside a guarded one in its file.
 * The proxy's matcher skips some paths, so each handler checks for itself.
 */
describe("every handler that changes something", async () => {
  const root = path.join(process.cwd(), "src/app");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => /^route\.[jt]sx?$/.test(path.basename(file)));
  const handlers = (
    await Promise.all(
      files.map(async (file) => {
        const routeModule: Record<string, unknown> = await import(path.join(root, file));
        return ["POST", "PUT", "PATCH", "DELETE"].flatMap((method) => {
          const handler = routeModule[method];
          return typeof handler === "function" ? [{ method, file, handler }] : [];
        });
      }),
    )
  ).flat();

  it("is found by this test", () => expect(handlers.length).toBeGreaterThan(30));

  it.each(handlers.filter(({ file }) => !EXEMPT_FILES.has(file)))("$method $file refuses a cross-site request and writes nothing", async ({ method, file, handler }) => {
    const respond = (call: FakeCall) => ok(call.table === "workspace_members" ? { role: "owner" } : null);
    const user = createFakeSupabase({ respond });
    const admin = createFakeSupabase({ respond });
    clients.user = user;
    clients.admin = admin;
    const params = Object.fromEntries(
      [...file.matchAll(/\[(\w+)\]/g)].map(([, name = ""]) => [name, name === "action" ? "accept" : "1"]),
    );
    const cross = new NextRequest(URL_, { method, headers: { "sec-fetch-site": "cross-site" } });
    const response: unknown = await handler(cross, { params: Promise.resolve(params) });
    if (!(response instanceof Response)) throw new Error("the handler returned no response");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { reason: "cross_origin" } });
    expect([...user.calls, ...admin.calls].filter((call) => call.op !== "select")).toEqual([]);
  });

  it("exempts the same paths as the proxy", () => {
    expect([...EXEMPT_FILES].map((file) => `/${path.dirname(file)}`)).toEqual([...ORIGIN_EXEMPT_PATHS]);
  });

  it.each(handlers.filter(({ file }) => EXEMPT_FILES.has(file)))(
    "$method $file refuses an unsigned request and touches no database",
    async ({ method, handler }) => {
      vi.stubEnv("BILLING_ENABLED", "true");
      vi.stubEnv("DODO_PAYMENTS_WEBHOOK_SECRET", "whsec_dGVzdC1zZWNyZXQtdGVzdC1zZWNyZXQ=");
      vi.stubEnv("DODO_PAYMENTS_PRODUCT_ID", "pdt_test");
      const user = createFakeSupabase({ respond: () => ok(null) });
      const admin = createFakeSupabase({ respond: () => ok(null) });
      clients.user = user;
      clients.admin = admin;
      const response: unknown = await handler(new NextRequest(URL_, { method, body: "{}" }));
      vi.unstubAllEnvs();
      if (!(response instanceof Response)) throw new Error("the handler returned no response");
      expect(response.status).toBe(401);
      expect([...user.calls, ...admin.calls]).toEqual([]);
    },
  );
});
