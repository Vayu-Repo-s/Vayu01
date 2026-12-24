import { describe, expect, it } from "vitest";
import { parseCsv, parseMetaAdsCsv } from "./csv";

const HEADER =
  "Day,Campaign name,Campaign ID,Ad set name,Ad set ID,Ad name,Ad ID,Amount spent (INR),Impressions,Reach," +
  "3-second video plays,ThruPlays,Video plays,Video plays at 25%,Video plays at 50%,Video plays at 75%," +
  "Video plays at 95%,Video plays at 100%,Video average play time,Outbound clicks,Link clicks," +
  "Landing page views,Adds to cart,Purchases,Purchases conversion value,Website purchases,Website purchases conversion value";

const row = (day: string, adId: string, spend = "1,234.50") =>
  `${day},"Spring, 2026",111,Broad,222,"Hook ""A""",${adId},"${spend}",10000,8000,3000,900,6000,2500,1500,1000,700,600,4.5,120,150,90,20,5,499.5,4,400`;

describe("parseCsv", () => {
  it("handles BOM, quotes, escaped quotes, CRLF and blank lines", () => {
    expect(parseCsv('\uFEFFa,"b,c","d ""e"""\r\n\r\n1,2,3\n')).toEqual([
      ["a", "b,c", 'd "e"'],
      ["1", "2", "3"],
    ]);
  });
});

describe("parseMetaAdsCsv", () => {
  it("maps an Ads Manager export to daily ad rows", () => {
    const text = [HEADER, row("2026-12-16", "333"), row("2026-12-17", "333"), ",,,,,,,999,,,,,,,,,,,,,,,,,,,"].join("\n");
    const result = parseMetaAdsCsv({ text, purchaseActionType: "omni_purchase" });
    if (result.kind !== "ok") throw new Error(result.errors.join("\n"));
    expect(result.currency).toBe("INR");
    expect(result.skippedRows).toBe(1);
    expect(result.warnings).toEqual([]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({
      metaCampaignId: "111",
      campaignName: "Spring, 2026",
      adName: 'Hook "A"',
      date: "2026-12-16",
      rankings: null,
      raw: null,
    });
    expect(result.rows[0]?.metrics).toMatchObject({
      spend: "1234.50",
      video_3s_views: 3000,
      thruplays: 900,
      watch_time_sec_total: "27000.000",
      purchases: 5,
      purchase_value: "499.5",
    });
  });

  it("uses the Website purchase columns for the pixel purchase type", () => {
    const result = parseMetaAdsCsv({ text: [HEADER, row("2026-12-16", "333")].join("\n"), purchaseActionType: "offsite_conversion.fb_pixel_purchase" });
    if (result.kind !== "ok") throw new Error(result.errors.join("\n"));
    expect(result.rows[0]?.metrics.purchases).toBe(4);
    expect(result.rows[0]?.metrics.purchase_value).toBe("400");
    // "Website adds to cart" is absent: left out (unchanged in the DB), with a warning.
    expect(result.rows[0]?.metrics).not.toHaveProperty("add_to_cart");
    expect(result.warnings.some((w) => w.includes("website adds to cart"))).toBe(true);
  });

  it("rejects missing id columns, duplicate ad-days, spreadsheet-mangled ids and bad dates", () => {
    const noIds = parseMetaAdsCsv({ text: "Day,Ad name,Amount spent (INR)\n2026-12-16,x,1", purchaseActionType: "omni_purchase" });
    expect(noIds.kind).toBe("error");

    const dup = parseMetaAdsCsv({ text: [HEADER, row("2026-12-16", "333"), row("2026-12-16", "333")].join("\n"), purchaseActionType: "omni_purchase" });
    expect(dup.kind === "error" && dup.errors[0]).toMatch(/duplicate ad 333 on 2026-12-16/);

    const sci = parseMetaAdsCsv({ text: [HEADER, row("2026-12-16", "1.23E+16")].join("\n"), purchaseActionType: "omni_purchase" });
    expect(sci.kind === "error" && sci.errors[0]).toMatch(/not a numeric Meta id/);

    const date = parseMetaAdsCsv({ text: [HEADER, row("12/16/2026", "333")].join("\n"), purchaseActionType: "omni_purchase" });
    expect(date.kind === "error" && date.errors[0]).toMatch(/not YYYY-MM-DD/);

    const money = parseMetaAdsCsv({ text: [HEADER, row("2026-12-16", "333", "abc")].join("\n"), purchaseActionType: "omni_purchase" });
    expect(money.kind === "error" && money.errors[0]).toMatch(/not a non-negative number/);
  });

  it("accepts equal Reporting starts/ends instead of Day and warns on missing optional columns", () => {
    const text = "Reporting starts,Reporting ends,Campaign ID,Ad set ID,Ad ID,Amount spent (USD)\n2026-12-16,2026-12-16,1,2,3,10";
    const result = parseMetaAdsCsv({ text, purchaseActionType: "omni_purchase" });
    if (result.kind !== "ok") throw new Error(result.errors.join("\n"));
    expect(result.currency).toBe("USD");
    expect(result.rows[0]?.metrics).not.toHaveProperty("impressions");
    expect(result.rows[0]?.metrics.spend).toBe("10");
    expect(result.warnings.length).toBeGreaterThan(5);

    const range = parseMetaAdsCsv({
      text: "Reporting starts,Reporting ends,Campaign ID,Ad set ID,Ad ID,Amount spent (USD)\n2026-12-01,2026-12-16,1,2,3,10",
      purchaseActionType: "omni_purchase",
    });
    expect(range.kind).toBe("error");
  });
});

// Header layout of a real Ads Manager export: duplicate "Ad set name" and
// "Result value type", "15-second ThruPlays", "-" rankings, delivery statuses,
// Website (pixel) purchase columns and no Video plays / Link clicks columns.
const REAL_HEADER = [
  "Campaign name", "Ad set name", "Ad name", "Ads", "Campaign ID", "Ad set ID", "Ad ID", "Day", "Delivery status",
  "Delivery level", "Attribution setting", "Result type", "Results", "Cost per result", "Result value type",
  "Results ROAS", "Result value type", "Results value", "Amount spent (INR)", "Impressions", "Reach", "Frequency",
  "CPM (cost per 1,000 impressions)", "Purchases", "Quality ranking", "Engagement rate ranking",
  "Conversion rate ranking", "Ad set name", "Purchase ROAS (return on ad spend)", "CPC (cost per link click)",
  "Hook Rate", "Hold Rate", "LD to Add to cart ratio", "CTR (all)", "CPC (all)", "3-second video plays",
  "15-second ThruPlays", "Outbound clicks", "Landing page views", "Website adds to cart", "Website purchases",
  "Website purchases conversion value", "Reporting starts", "Reporting ends", "Results (initial)",
].map((h) => (h.includes(",") ? `"${h}"` : h)).join(",");

// Every value below is invented: only the header layout and the export quirks
// (quoted names, a duplicate "Ad set name", "-" rankings, empty cells) are real.
const realRow = ({ status, delivered }: { status: string; delivered: boolean }) =>
  [
    '"Demo Campaign A, Test"', "Demo Ad Set 1", "Demo Ad 1", "Demo Ad 1", "9001", "9002",
    delivered ? "9003" : "9004", "2026-01-10", status, "ad", '"7-day click, 1-day view or 1-day engaged view"',
    delivered ? "Website purchases" : "", delivered ? "2" : "", delivered ? "150" : "",
    "Website purchases conversion value", delivered ? "3" : "", "Website purchases conversion value",
    delivered ? "900" : "", delivered ? "300" : "0", delivered ? "1000" : "0", delivered ? "800" : "0",
    "1.25", "300", delivered ? "2" : "", "-", "Average", "-", "Demo Ad Set 1",
    "3", "15", "20", "20", "50", "2", "10",
    delivered ? "200" : "", delivered ? "40" : "", delivered ? "20" : "", delivered ? "10" : "",
    delivered ? "5" : "", delivered ? "2" : "", delivered ? "900" : "", "2026-01-10", "2026-01-10", "",
  ].join(",");

describe("parseMetaAdsCsv with a real Ads Manager export layout", () => {
  const text = [REAL_HEADER, realRow({ status: "active", delivered: true }), realRow({ status: "rejected", delivered: false })].join("\r\n");
  const result = parseMetaAdsCsv({ text, purchaseActionType: "offsite_conversion.fb_pixel_purchase" });

  it("reads 15-second ThruPlays as thruplays and the Website purchase columns", () => {
    if (result.kind !== "ok") throw new Error(result.errors.join("\n"));
    expect(result.currency).toBe("INR");
    expect(result.skippedRows).toBe(0);
    expect(result.rows[0]).toMatchObject({
      metaCampaignId: "9001",
      campaignName: "Demo Campaign A, Test",
      adSetName: "Demo Ad Set 1",
      adName: "Demo Ad 1",
      date: "2026-01-10",
    });
    expect(result.rows[0]?.metrics).toEqual({
      spend: "300",
      impressions: 1000,
      reach: 800,
      video_3s_views: 200,
      thruplays: 40,
      outbound_clicks: 20,
      landing_page_views: 10,
      add_to_cart: 5,
      purchases: 2,
      purchase_value: "900",
    });
    expect(result.warnings.some((w) => w.includes("thruplays"))).toBe(false);
  });

  it("treats empty metric cells of an undelivered (rejected) ad as 0", () => {
    if (result.kind !== "ok") throw new Error(result.errors.join("\n"));
    expect(result.rows[1]?.metrics).toMatchObject({ spend: "0", thruplays: 0, video_3s_views: 0, purchases: 0, purchase_value: "0" });
  });

  it("still accepts the older plain ThruPlays header", () => {
    const legacy = parseMetaAdsCsv({
      text: "Day,Campaign ID,Ad set ID,Ad ID,Amount spent (INR),ThruPlays\n2026-01-10,1,2,3,10,7",
      purchaseActionType: "omni_purchase",
    });
    if (legacy.kind !== "ok") throw new Error(legacy.errors.join("\n"));
    expect(legacy.rows[0]?.metrics.thruplays).toBe(7);
  });
});
