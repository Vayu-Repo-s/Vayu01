import { describe, expect, it } from "vitest";
import {
  AD_ACCOUNT_REGAIN_MIN_PCT,
  adAccountRegainMinutes,
  computeBackoffUntil,
  createUsageGuard,
  isThrottleErrorCode,
  parseUsageHeaders,
  scopedRegainMinutes,
  UtilizationStop,
  type MetaUsage,
} from "./rate-limit";

describe("parseUsageHeaders", () => {
  it("returns null without usage headers", () => {
    expect(parseUsageHeaders(new Headers())).toBeNull();
  });

  it("reads the highest utilisation and Meta's wait", () => {
    const usage = parseUsageHeaders(
      new Headers({
        "X-Business-Use-Case-Usage": JSON.stringify({
          "123": [{ type: "ads_insights", call_count: 40, total_cputime: 12, total_time: 95, estimated_time_to_regain_access: 7 }],
        }),
        "X-FB-Ads-Insights-Throttle": JSON.stringify({ app_id_util_pct: 10, acc_id_util_pct: 55, ads_api_access_tier: "development_access" }),
        "X-Ad-Account-Usage": JSON.stringify({ acc_id_util_pct: 20, reset_time_duration: 600 }),
      }),
    );
    expect(usage?.maxUtilPct).toBe(95);
    // The ad account is at 20%, so its reset_time_duration is not a wait; BUC asked for 7.
    expect(usage?.regainAccessMinutes).toBe(7);
    expect(usage?.insightsThrottle?.acc_id_util_pct).toBe(55);
  });

  it("ignores malformed headers", () => {
    const usage = parseUsageHeaders(new Headers({ "X-FB-Ads-Insights-Throttle": "{not json", "X-Ad-Account-Usage": '{"acc_id_util_pct":"12"}' }));
    expect(usage?.insightsThrottle).toBeNull();
    expect(usage?.maxUtilPct).toBe(12);
  });
});

describe("throttle handling", () => {
  it("recognises throttle codes", () => {
    for (const code of [4, 17, 32, 613, 80000, 80004, 80014]) expect(isThrottleErrorCode(code)).toBe(true);
    for (const code of [1, 100, 190, 80015]) expect(isThrottleErrorCode(code)).toBe(false);
  });

  it("backs off exponentially with a cap and honours Meta's wait", () => {
    const now = new Date("2026-12-18T00:00:00Z");
    const minutes = (d: Date) => (d.getTime() - now.getTime()) / 60_000;
    const noJitter = () => 0;
    expect(minutes(computeBackoffUntil({ now, consecutiveThrottles: 1, regainAccessMinutes: 0, random: noJitter }))).toBe(5);
    expect(minutes(computeBackoffUntil({ now, consecutiveThrottles: 3, regainAccessMinutes: 0, random: noJitter }))).toBe(20);
    expect(minutes(computeBackoffUntil({ now, consecutiveThrottles: 9, regainAccessMinutes: 0, random: noJitter }))).toBe(60);
    expect(minutes(computeBackoffUntil({ now, consecutiveThrottles: 1, regainAccessMinutes: 30, random: noJitter }))).toBe(30);
    expect(minutes(computeBackoffUntil({ now, consecutiveThrottles: 1, regainAccessMinutes: 0, random: () => 1 }))).toBe(6);
  });
});

function usageFrom(headers: Record<string, unknown>): MetaUsage {
  const usage = parseUsageHeaders(new Headers(Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, JSON.stringify(v)]))));
  if (usage === null) throw new Error("expected usage");
  return usage;
}

const buc = (type: string | undefined, pct: number, regain = 0) => ({
  "X-Business-Use-Case-Usage": {
    act_1: [{ ...(type === undefined ? {} : { type }), call_count: 1, total_cputime: pct, total_time: 1, estimated_time_to_regain_access: regain }],
  },
});

describe("usage buckets", () => {
  it("scopes each header: ads_insights and the insights throttle to insights, other BUC types and ad-account usage to management", () => {
    const usage = usageFrom({
      ...buc("ads_management", 92, 30),
      "X-FB-Ads-Insights-Throttle": { app_id_util_pct: 3, acc_id_util_pct: 2 },
      "X-Ad-Account-Usage": { acc_id_util_pct: 40, reset_time_duration: 120 },
    });
    expect(usage.buckets).toEqual(
      expect.arrayContaining([
        { name: "buc:ads_management", scope: "management", utilPct: 92, regainMinutes: 30 },
        { name: "insights_throttle", scope: "insights", utilPct: 3, regainMinutes: 0 },
        { name: "ad_account", scope: "management", utilPct: 40, regainMinutes: 0 },
      ]),
    );
    expect(usage.maxUtilPct).toBe(92);
    expect(scopedRegainMinutes(usage.buckets, "insights")).toBe(0);
    expect(scopedRegainMinutes(usage.buckets, "management")).toBe(30);
  });

  it("X-Ad-Account-Usage reset_time_duration is a wait only at 80% or more", () => {
    const at = (pct: number) =>
      usageFrom({ "X-Ad-Account-Usage": { acc_id_util_pct: pct, reset_time_duration: 600 } }).buckets[0]?.regainMinutes;
    expect(at(0)).toBe(0);
    expect(at(79)).toBe(0);
    expect(at(80)).toBe(10);
    expect(at(100)).toBe(10);
    expect(adAccountRegainMinutes({ reset_time_duration: 600 })).toBe(0);
    expect(AD_ACCOUNT_REGAIN_MIN_PCT).toBe(80);
  });

  it("an untyped BUC entry counts for both budgets", () => {
    const usage = usageFrom(buc(undefined, 91, 5));
    expect(usage.buckets[0]?.scope).toBe("both");
    expect(scopedRegainMinutes(usage.buckets, "insights")).toBe(5);
  });
});

describe("createUsageGuard buckets", () => {
  it("ads_management at 92% does not block ads_insights at 2%", () => {
    const guard = createUsageGuard();
    guard.record(
      usageFrom({
        "X-Business-Use-Case-Usage": {
          act_1: [
            { type: "ads_management", call_count: 10, total_cputime: 92, total_time: 15 },
            { type: "ads_insights", call_count: 1, total_cputime: 2, total_time: 1 },
          ],
        },
      }),
    );
    guard.record(usageFrom(buc("ads_insights", 2)));
    expect(() => guard.check("insights")).not.toThrow();
    expect(() => guard.check("management")).toThrow(UtilizationStop);
    expect(() => guard.check()).toThrow(UtilizationStop);
    expect(guard.utilPct("insights")).toBe(2);
    expect(guard.utilPct("management")).toBe(92);
  });

  it("keeps each bucket's newest reading across responses that only report some buckets", () => {
    const guard = createUsageGuard();
    guard.record(usageFrom(buc("ads_management", 92, 12)));
    // An Insights response carries only the ads_insights bucket: management stays hot.
    guard.record(usageFrom(buc("ads_insights", 5)));
    expect(guard.utilPct("management")).toBe(92);
    expect(guard.regainMinutes("management")).toBe(12);
    expect(guard.latest()?.maxUtilPct).toBe(92);
    // A newer management reading replaces the old one.
    guard.record(usageFrom(buc("ads_management", 30)));
    expect(guard.utilPct("management")).toBe(30);
    expect(() => guard.check("management")).not.toThrow();
  });

  it("ads_insights at 95% stops Insights but not metadata reads, and the stop names the bucket", () => {
    const guard = createUsageGuard();
    guard.record(usageFrom({ "X-FB-Ads-Insights-Throttle": { acc_id_util_pct: 95 } }));
    expect(() => guard.check("management")).not.toThrow();
    let stop: unknown = null;
    try {
      guard.check("insights");
    } catch (error) {
      stop = error;
    }
    expect(stop).toBeInstanceOf(UtilizationStop);
    if (!(stop instanceof UtilizationStop)) return;
    expect(stop.scope).toBe("insights");
    expect(stop.utilPct).toBe(95);
    expect(stop.message).toContain("ads_insights");
  });

  it("does nothing before Meta reports usage", () => {
    const guard = createUsageGuard();
    expect(() => guard.check("insights")).not.toThrow();
    expect(guard.latest()).toBeNull();
    expect(guard.regainMinutes("management")).toBe(0);
  });
});
