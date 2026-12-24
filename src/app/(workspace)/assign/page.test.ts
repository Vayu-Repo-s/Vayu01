import { expect, it, vi } from "vitest";
import { ConnectAdRedirect } from "../connect-ad/page";
import { Management } from "../_manage/management";
import Page from "./page";

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error("redirect:" + to);
  },
}));
vi.mock("../_manage/management", () => ({ Management: () => null }));

it("renders the assign management section", () => {
  const element = Page();
  expect(element.type).toBe(Management);
  expect(element.props).toEqual({ section: "assign" });
});

it.each([
  [{}, "/assign"],
  [{ filter: "review" }, "/assign?filter=review"],
  [{ filter: "ready", scope: "ad_set" }, "/assign?filter=ready&scope=ad_set"],
  [{ filter: ["ready", "review"], empty: undefined }, "/assign?filter=ready&filter=review"],
])("redirects the old /connect-ad address, keeping %j", async (search, to) => {
  await expect(ConnectAdRedirect({ searchParams: Promise.resolve(search) })).rejects.toThrow(
    new Error("redirect:" + to),
  );
});
