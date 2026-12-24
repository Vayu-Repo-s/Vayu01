import { expect, it, vi } from "vitest";
import { BriefsRedirect } from "../briefs/page";
import { BriefsGate } from "../_briefs/gate";
import Page from "./page";

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error("redirect:" + to);
  },
}));
vi.mock("../_briefs/gate", () => ({ BriefsGate: () => null }));

it("renders the submissions gate", () => {
  expect(Page().props.children.type).toBe(BriefsGate);
});

it.each([
  [{}, "/submissions"],
  [{ status: "waiting_for_review", product_id: "2" }, "/submissions?status=waiting_for_review&product_id=2"],
  [{ role: ["hook", "cta"], status: undefined }, "/submissions?role=hook&role=cta"],
])("redirects the old /briefs address, keeping %j", async (search, to) => {
  await expect(BriefsRedirect({ searchParams: Promise.resolve(search) })).rejects.toThrow(
    new Error("redirect:" + to),
  );
});
