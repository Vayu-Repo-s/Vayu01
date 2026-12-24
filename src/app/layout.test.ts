import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "--font-geist-sans" }),
  Geist_Mono: () => ({ variable: "--font-geist-mono" }),
}));

vi.mock("./globals.css", () => ({}));

import { metadata } from "./layout";

describe("root layout metadata", () => {
  it("leaves referrer unset so the HTTP Referrer-Policy header controls it", () => {
    expect(metadata.referrer).toBeUndefined();
  });
});
