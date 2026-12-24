import { describe, expect, it } from "vitest";
import { suggestFromName, tokenize } from "./name-parser";

const editors = [
  { id: 1, name: "Manish" },
  { id: 2, name: "Priya Sharma" },
  { id: 3, name: "José" },
];
const products = [
  { id: 10, name: "Product X" },
  { id: 11, name: "Glow Serum" },
  { id: 12, name: "Body Lotion" },
];

const run = (name: string) => suggestFromName({ name, editors, products });

describe("tokenize", () => {
  it("splits separators, camelCase and letter/digit runs, strips accents", () => {
    expect(tokenize("Manish_ProductX_Hook#1")).toEqual(["manish", "product", "x", "hook", "1"]);
    expect(tokenize("  JOSÉ--glow.serum  hook2 ")).toEqual(["jose", "glow", "serum", "hook", "2"]);
    expect(tokenize("___")).toEqual([]);
  });
});

describe("suggestFromName", () => {
  it("reads the canonical Editor_Product_Role#n name", () => {
    const s = run("Manish_ProductX_Hook#1");
    expect(s.editor?.best).toMatchObject({ id: 1, match: "exact", score: 1 });
    expect(s.product?.best).toMatchObject({ id: 10, match: "exact" });
    expect(s.role).toEqual({ value: "hook", source: "keyword" });
    expect(s.confidence).toBe(1);
  });

  it("ignores casing, spacing and separators, and joins split product words", () => {
    for (const name of ["manish - product x - HOOK 1", "MANISH productx hook1", "Manish|Product_X|hook"]) {
      const s = run(name);
      expect(s.editor?.best.id).toBe(1);
      expect(s.product?.best.id).toBe(10);
      expect(s.role.value).toBe("hook");
    }
    expect(run("Manish_GlowSerum_CTA").product?.best).toMatchObject({ id: 11, match: "exact" });
  });

  it("matches accents and the first word of a multi-word editor name", () => {
    expect(run("Jose_ProductX").editor?.best).toMatchObject({ id: 3, match: "exact" });
    expect(run("Priya_GlowSerum_Body").editor?.best).toMatchObject({ id: 2, match: "first_word", score: 0.7 });
  });

  it("falls back to 3+ letter prefixes, with lower confidence", () => {
    const s = run("Mani_Glow_hook");
    expect(s.editor?.best).toMatchObject({ id: 1, match: "prefix", score: 0.5 });
    expect(s.product?.best).toMatchObject({ id: 11, match: "first_word", score: 0.7 });
    expect(s.confidence).toBe(0.5);
    expect(run("Manish_Prod").product?.best).toMatchObject({ id: 10, match: "prefix", score: 0.5 });
    expect(run("Manish_productxl").product?.best).toMatchObject({ id: 10, match: "prefix" }); // one word starting with "productx"
    expect(run("Ma_ProductX").editor).toBeNull(); // too short to guess
  });

  it("defaults the role to full when no role word is present", () => {
    expect(run("Manish_ProductX").role).toEqual({ value: "full", source: "default" });
    expect(run("Manish_ProductX_full video").role).toEqual({ value: "full", source: "keyword" });
    expect(run("Manish_ProductX_Call to Action").role).toEqual({ value: "cta", source: "keyword" });
  });

  it("lets a product named with a role word keep it, and still finds the role tag", () => {
    const s = run("Manish_BodyLotion_Hook#2");
    expect(s.product?.best.id).toBe(12);
    expect(s.role.value).toBe("hook");
    expect(run("Manish_BodyLotion").role.source).toBe("default");
  });

  it("never lets a fuzzy match swallow a role word", () => {
    const s = suggestFromName({ name: "Manish_Hook", editors, products: [{ id: 20, name: "Hooked Serum" }] });
    expect(s.product).toBeNull();
    expect(s.role.value).toBe("hook");
    // No product: the confidence is the editor match alone (a link's product is optional).
    expect(s.confidence).toBe(1);
  });

  it("does not reuse the editor's words for the product", () => {
    const s = suggestFromName({
      name: "Glow_Manish",
      editors: [{ id: 1, name: "Glow" }],
      products: [{ id: 11, name: "Glow" }],
    });
    expect(s.editor?.best.id).toBe(1);
    expect(s.product).toBeNull();
  });

  it("flags ties as ambiguous and prefers the longer exact match", () => {
    const tie = suggestFromName({
      name: "Manish_X",
      editors: [
        { id: 1, name: "Manish" },
        { id: 4, name: "manish" },
      ],
      products,
    });
    expect(tie.editor).toMatchObject({ best: { id: 1 }, ambiguous: true });
    expect(tie.editor?.alternatives.map((a) => a.id)).toEqual([4]);

    const longer = suggestFromName({
      name: "Manish_ProductX_Pro_hook",
      editors,
      products: [
        { id: 10, name: "Product X" },
        { id: 13, name: "Product X Pro" },
      ],
    });
    expect(longer.product).toMatchObject({ best: { id: 13 }, ambiguous: false });
  });

  it("never resolves inherited Object.prototype keys as roles", () => {
    for (const word of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      const s = run(`Manish_ProductX_${word}`);
      expect(s.role).toEqual({ value: "full", source: "default" });
      expect(JSON.parse(JSON.stringify(s.role))).toEqual({ value: "full", source: "default" });
    }
    expect(run("Manish_ProductX_constructor_cta").role).toEqual({ value: "cta", source: "keyword" });
  });

  it("returns nothing for empty or unrelated names", () => {
    expect(run("")).toMatchObject({ editor: null, product: null, confidence: 0 });
    expect(run("Summer sale 2026")).toMatchObject({ editor: null, product: null });
  });
});
