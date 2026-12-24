import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const signOut = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { signOut } }) }));

import { POST } from "./route";

const post = (next?: string, origin = "https://app.example.com") => {
  const body = new FormData();
  if (next !== undefined) body.set("next", next);
  return POST(
    new NextRequest("https://app.example.com/auth/signout", {
      method: "POST",
      headers: { origin, host: "app.example.com", cookie: "vayu-workspace=28" },
      body,
    }),
  );
};

beforeEach(() => {
  signOut.mockReset().mockResolvedValue({ error: null });
});

describe("POST /auth/signout", () => {
  it.each([
    [undefined, "/login"],
    ["/invite", "/login?next=/invite"],
    ["/join", "/login?next=/join"],
  ])("signs out, forgets the workspace and goes on (next %j)", async (next, location) => {
    const response = await post(next);
    expect(signOut).toHaveBeenCalledOnce();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(location);
    expect(response.cookies.get("vayu-workspace")).toMatchObject({ value: "", path: "/", sameSite: "lax", maxAge: 0 });
  });

  it("changes nothing for another site's request", async () => {
    const response = await post(undefined, "https://evil.example");
    expect(response.status).toBe(403);
    expect(signOut).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
