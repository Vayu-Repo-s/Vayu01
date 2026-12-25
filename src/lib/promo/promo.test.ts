import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeClient, type FakeResult } from "@/test/fake-supabase";
import { promoClientKey } from "./client-key";
import { normalizePromoCode } from "./code";
import { getClaimedPromoOffer, getPromoOfferForCode } from "./promo";

const state = vi.hoisted((): { admin: FakeClient | null; cookie: string | undefined } => ({ admin: null, cookie: undefined }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    if (state.admin === null) throw new Error("no key");
    return state.admin.client;
  },
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-real-ip": "203.0.113.7" }),
  cookies: async () => ({
    get: (name: string) => (name === "vayu-promo-code" && state.cookie !== undefined ? { name, value: state.cookie } : undefined),
  }),
}));

const preview = (result: FakeResult) => {
  const admin = createFakeSupabase({ respond: () => result });
  state.admin = admin;
  return admin;
};
const available = ok([{ valid: true, free_days: 365, reason: "ok" }]);

beforeEach(() => {
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.stubEnv("SUPABASE_SECRET_KEY", "sb_secret_test");
  state.cookie = undefined;
  preview(available);
});
afterEach(() => vi.unstubAllEnvs());

describe("normalizePromoCode", () => {
  it.each([
    ["  Summer-Launch\n", "summer-launch"],
    ["a".repeat(64), "a".repeat(64)],
    ["12345678", "12345678"],
  ])("reads %j", (value, code) => expect(normalizePromoCode(value)).toBe(code));

  it.each(["", "short12", "a".repeat(65), "with space", "double--hyphen", "-leading1", "trailing-", "sl/ash123", "ünïcode-code", "nul\u0000code1"])(
    "refuses %j",
    (value) => expect(normalizePromoCode(value)).toBeNull(),
  );
});

describe("promoClientKey", () => {
  const key = (headers: Record<string, string>) => promoClientKey(new Headers(headers));

  it("is a keyed hash, never the address", () => {
    const hash = key({ "x-real-ip": "203.0.113.7" });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    vi.stubEnv("SUPABASE_SECRET_KEY", "sb_secret_other");
    expect(key({ "x-real-ip": "203.0.113.7" })).not.toBe(hash);
  });

  it("can't be changed by a made-up forwarded address", () => {
    const real = key({ "x-real-ip": "203.0.113.7" });
    expect(key({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1" })).toBe(real);
    expect(key({ "x-forwarded-for": "198.51.100.1, 203.0.113.7" })).toBe(real);
    expect(key({ "x-forwarded-for": "198.51.100.1" })).not.toBe(real);
  });

  it("counts an IPv6 /64 as one visitor, however it is written", () => {
    const network = key({ "x-real-ip": "2001:db8:0:1::1" });
    expect(key({ "x-real-ip": "2001:0DB8:0000:0001:ffff:1:2:3" })).toBe(network);
    expect(key({ "x-real-ip": "2001:db8:0:2::1" })).not.toBe(network);
    expect(key({ "x-real-ip": "::ffff:203.0.113.7" })).toBe(key({ "x-real-ip": "203.0.113.7" }));
  });

  it("counts visitors without a usable address together", () => {
    expect(key({})).toBe(key({ "x-real-ip": "nonsense", "x-forwarded-for": "" }));
  });
});

describe("getPromoOfferForCode", () => {
  it("looks a code up in its stored form, for this visitor", async () => {
    const admin = preview(available);
    expect(await getPromoOfferForCode(" Summer-Launch ")).toEqual({ kind: "available", freeDays: 365 });
    expect(admin.calls.map((call) => [call.table, call.payload])).toEqual([
      ["preview_promo_invite", { p_code: "summer-launch", p_client_key: promoClientKey(new Headers({ "x-real-ip": "203.0.113.7" })) }],
    ]);
  });

  it.each([
    ["invalid", { kind: "unavailable", reason: "invalid" }],
    ["expired", { kind: "unavailable", reason: "expired" }],
    ["exhausted", { kind: "unavailable", reason: "exhausted" }],
    ["revoked", { kind: "unavailable", reason: "revoked" }],
    ["throttled", { kind: "throttled" }],
  ])("reads %s", async (reason, offer) => {
    preview(ok([{ valid: false, free_days: null, reason }]));
    expect(await getPromoOfferForCode("summer-launch")).toEqual(offer);
  });

  it.each([
    ["a failed lookup", fail("db down")],
    ["no row", ok([])],
    ["a leaked label", ok([{ valid: true, free_days: 365, reason: "ok", label: "x" }])],
    ["a valid row without days", ok([{ valid: true, free_days: null, reason: "ok" }])],
  ])("is an error for %s", async (_case, result) => {
    preview(result);
    expect(await getPromoOfferForCode("summer-launch")).toEqual({ kind: "error" });
  });

  it("is an error without the server's key", async () => {
    state.admin = null;
    expect(await getPromoOfferForCode("summer-launch")).toEqual({ kind: "error" });
  });

  it.each([
    ["a code no invite can have", "true", "x"],
    ["any code while billing is off", "", "summer-launch"],
  ])("asks nobody about %s", async (_case, billing, code) => {
    vi.stubEnv("BILLING_ENABLED", billing);
    const admin = preview(available);
    expect(await getPromoOfferForCode(code)).toEqual({ kind: "unavailable", reason: "invalid" });
    expect(admin.calls).toEqual([]);
  });
});

describe("getClaimedPromoOffer", () => {
  it("is none without the cookie, and while billing is off", async () => {
    const admin = preview(available);
    expect(await getClaimedPromoOffer()).toEqual({ kind: "none" });
    state.cookie = "summer-launch";
    vi.stubEnv("BILLING_ENABLED", "");
    expect(await getClaimedPromoOffer()).toEqual({ kind: "none" });
    expect(admin.calls).toEqual([]);
  });

  it("previews the claimed code", async () => {
    state.cookie = "summer-launch";
    expect(await getClaimedPromoOffer()).toEqual({ kind: "available", freeDays: 365 });
  });
});
