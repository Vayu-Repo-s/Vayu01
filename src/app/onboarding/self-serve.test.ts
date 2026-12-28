import { afterEach, describe, expect, it, vi } from "vitest";
import { submitWorkspace } from "./self-serve";

const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

describe("submitWorkspace", () => {
  it("sends only the workspace name and accepts a 201", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ workspace_id: 9 }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(submitWorkspace("Acme", signal)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"name":"Acme"}',
      signal,
    });
  });

  it.each([
    [402, { code: "billing_required", reason: "workspace_limit_reached" }, "unlimited workspaces"],
    [403, { reason: "email_unconfirmed" }, "Confirm your email address"],
    [500, { code: "server_error" }, "Please try again"],
  ] as const)("explains HTTP %s", async (status, error, expected) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error }, { status })));
    const refresh = vi.fn();
    await expect(submitWorkspace("Acme", signal, refresh)).resolves.toContain(expected);
    expect(refresh).toHaveBeenCalledTimes(status === 402 ? 1 : 0);
  });
});
