import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { regenerateAvatar, RegenerateAvatar, uploadMyAvatar } from "./regenerate-avatar";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
afterEach(() => vi.unstubAllGlobals());

it("posts an empty request and returns the generated avatar", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ avatar_url: "/peeps/v1/7.svg" }));
  vi.stubGlobal("fetch", fetch);
  expect(await regenerateAvatar(14)).toBe("/peeps/v1/7.svg");
  expect(fetch).toHaveBeenCalledWith(
    "/api/workspaces/14/my-avatar",
    expect.objectContaining({ method: "POST", body: undefined, headers: undefined }),
  );
});

it("rejects a failed request or a response that is not a generated avatar", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ avatar_url: "https://example.org/a.png" })));
  await expect(regenerateAvatar(14)).rejects.toThrow("Invalid avatar response");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: {} }, { status: 403 })));
  await expect(regenerateAvatar(14)).rejects.toThrow("permission");
});

const png = new File([new Uint8Array([137, 80, 78, 71])], "avatar.png", { type: "image/png" });
const uploaded = "/api/workspaces/14/avatars/12345678-1234-4567-8234-123456789abc.png";

it("uploads the file as multipart and returns this workspace's private path", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ avatar_url: uploaded }));
  vi.stubGlobal("fetch", fetch);
  expect(await uploadMyAvatar(14, png)).toBe(uploaded);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("/api/workspaces/14/my-avatar");
  expect(init).toMatchObject({ method: "PUT", headers: undefined });
  expect(init.body.get("file")).toBe(png);
});

it("rejects a failed upload or an avatar that is not this workspace's upload", async () => {
  for (const avatar_url of [uploaded.replace("14/", "15/"), "/peeps/v1/7.svg", "https://example.org/a.png"]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ avatar_url })));
    await expect(uploadMyAvatar(14, png)).rejects.toThrow("Invalid avatar response");
  }
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ error: { message: "Image too large." } }, { status: 413 })),
  );
  await expect(uploadMyAvatar(14, png)).rejects.toThrow("Image too large.");
});

it("offers both actions, named by whether there is already a photo", () => {
  const actions = (current: string | null) =>
    renderToStaticMarkup(createElement(RegenerateAvatar, { workspace: 14, current, onChange: () => {} }));
  for (const current of ["https://example.org/a.png", uploaded, "/peeps/v1/7.svg", null])
    expect(actions(current)).toContain("New avatar");
  expect(actions(uploaded)).toContain("Change photo");
  expect(actions("/peeps/v1/7.svg")).toContain("Upload photo");
  expect(actions(null)).toContain("Upload photo");
  expect(actions(null)).toMatch(/<input type="file" accept="[^"]*image\/png[^"]*" aria-label="Choose your photo"/);
});
