import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeClient, type FakeResult } from "@/test/fake-supabase";
import * as route from "./route";

const clients = vi.hoisted((): { admin: FakeClient | null } => ({ admin: null }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => clients.admin?.client }));

const claim = (body: unknown, origin = "https://app.example.com") =>
  route.POST(
    new NextRequest(`${origin}/api/promo/claim`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-real-ip": "203.0.113.7" },
    }),
  );
const preview = (result: FakeResult) => {
  const admin = createFakeSupabase({ respond: () => result });
  clients.admin = admin;
  return admin;
};
const refused = (reason: string) => ok([{ valid: false, free_days: null, reason }]);

beforeEach(() => {
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.stubEnv("SUPABASE_SECRET_KEY", "sb_secret_test");
  preview(ok([{ valid: true, free_days: 365, reason: "ok" }]));
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/promo/claim", () => {
  it("remembers a good code for 7 days and uses nothing", async () => {
    const admin = preview(ok([{ valid: true, free_days: 365, reason: "ok" }]));
    const response = await claim({ code: " Summer-Launch " });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ free_days: 365 });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^vayu-promo-code=summer-launch;/);
    for (const part of ["Path=/", "Max-Age=604800", "HttpOnly", "Secure"]) expect(cookie).toContain(part);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(admin.calls.map((call) => call.table)).toEqual(["preview_promo_invite"]);
  });

  it("leaves Secure out on plain http, so local development works", async () => {
    expect((await claim({ code: "summer-launch" }, "http://localhost:3000")).headers.get("set-cookie")).not.toContain("Secure");
  });

  it.each([
    ["invalid", 404, "not_found"],
    ["expired", 409, "conflict"],
    ["exhausted", 409, "conflict"],
    ["revoked", 409, "conflict"],
  ])("refuses an %s code with %i and keeps an earlier claim", async (reason, status, code) => {
    preview(refused(reason));
    const response = await claim({ code: "summer-launch" });
    expect(response.status).toBe(status);
    expect((await response.json()).error).toMatchObject({ code, reason });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("holds a guessing visitor back", async () => {
    preview(refused("throttled"));
    const response = await claim({ code: "summer-launch" });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("900");
    expect((await response.json()).error).toMatchObject({ reason: "promo_throttled", retry_after_seconds: 900 });
  });

  it("answers 404 without a lookup for a code no invite can have, and while billing is off", async () => {
    const admin = preview(fail("unused"));
    expect((await claim({ code: "x" })).status).toBe(404);
    vi.stubEnv("BILLING_ENABLED", "");
    expect((await claim({ code: "summer-launch" })).status).toBe(404);
    expect(admin.calls).toEqual([]);
  });

  it.each([{}, { code: "" }, { code: 5 }, { code: "a".repeat(201) }, { code: "summer-launch", extra: 1 }])("400s for %j", async (body) => {
    expect((await claim(body)).status).toBe(400);
  });

  it("hides a database error", async () => {
    preview(fail("db down"));
    const response = await claim({ code: "summer-launch" });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("db down");
  });
});

describe("DELETE /api/promo/claim", () => {
  it("forgets the code", async () => {
    const response = await route.DELETE(new NextRequest("https://app.example.com/api/promo/claim", { method: "DELETE" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cleared: true });
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^vayu-promo-code=;/);
    for (const part of ["Path=/", "Max-Age=0", "Expires=Thu, 01 Jan 1970", "HttpOnly"]) expect(cookie).toContain(part);
  });

  it("has no GET, so opening a link can't claim or use anything", () => {
    expect(Object.keys(route).sort()).toEqual(["DELETE", "POST"]);
  });
});
