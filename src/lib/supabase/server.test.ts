import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => {
    calls.push("cookies");
    return { getAll: () => [], set: () => undefined };
  }),
}));
vi.mock("next/cache", () => ({
  io: vi.fn(async () => {
    calls.push("io");
  }),
}));
vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => {
    calls.push("createServerClient");
    return { auth: {} };
  }),
}));

const { createClient } = await import("./server");

describe("createClient (server)", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("awaits io() after cookies() and before building the client", async () => {
    await createClient();
    expect(calls).toEqual(["cookies", "io", "createServerClient"]);
  });
});
