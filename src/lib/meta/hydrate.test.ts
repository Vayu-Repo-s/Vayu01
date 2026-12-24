import { describe, expect, it } from "vitest";
import { orderByPriority, type LinkedTargets } from "./hydrate";

const ad = (id: number, metaAdId: string, adSetId = 1, campaignId = 1) => ({
  id,
  meta_ad_id: metaAdId,
  ad_set_id: adSetId,
  campaign_id: campaignId,
});
const noLinks: LinkedTargets = { adIds: new Set(), adSetIds: new Set(), campaignIds: new Set() };
const order = (ads: ReturnType<typeof ad>[], linked: LinkedTargets, spend: [number, number][] = []) =>
  orderByPriority({ ads, linked, spend: new Map(spend) }).map((a) => a.meta_ad_id);

describe("orderByPriority", () => {
  it("puts ads linked by ad, ad set or campaign first, then sorts by spend (highest first)", () => {
    const ads = [ad(1, "a"), ad(2, "b", 20), ad(3, "c", 1, 30), ad(4, "d"), ad(5, "e")];
    const linked: LinkedTargets = { adIds: new Set([1]), adSetIds: new Set([20]), campaignIds: new Set([30]) };
    expect(order(ads, linked, [[1, 5], [2, 50], [3, 20], [4, 100], [5, 7]])).toEqual(["b", "c", "a", "d", "e"]);
  });

  it("orders ads with no spend after spending ones and breaks ties by Meta ad id", () => {
    const ads = [ad(3, "30"), ad(1, "10"), ad(2, "20"), ad(4, "40")];
    expect(order(ads, noLinks, [[4, 0.5], [2, 0.5]])).toEqual(["20", "40", "10", "30"]);
  });

  it("does not change the input array", () => {
    const ads = [ad(2, "b"), ad(1, "a")];
    order(ads, noLinks);
    expect(ads.map((a) => a.meta_ad_id)).toEqual(["b", "a"]);
  });
});
