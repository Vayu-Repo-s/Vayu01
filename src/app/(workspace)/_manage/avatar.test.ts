import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { imageType, avatarSource, isPhoto, uploadAvatar, privateAvatar, workspaceAvatar } from "./avatar";
import { AvatarPicker } from "./avatar-picker";
import { catalogBody } from "./model";
const base = "/api/workspaces/14";
const path = base + "/avatars/12345678-1234-4567-8234-123456789abc.png";
const png = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "avatar.png", {
  type: "image/png",
});
it("recognizes PNG, JPEG and SVG before decoding", async () => {
  expect(await imageType(png)).toBe("image/png");
  expect(await imageType(new File([new Uint8Array([255, 216, 255])], "a.jpg"))).toBe("image/jpeg");
  expect(await imageType(new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], "a.svg"))).toBe(
    "image/svg+xml",
  );
  await expect(imageType(new File(["not an image"], "a.png", { type: "image/png" }))).rejects.toThrow();
  await expect(imageType(new File([new ArrayBuffer(5 * 1024 * 1024 + 1)], "a.jpg"))).rejects.toThrow("5 MB");
});
it("supports legacy links and private paths only", () => {
  expect(avatarSource("https://example.org/photo.jpg")).toBe("https://example.org/photo.jpg");
  expect(avatarSource(path)).toBe(path);
  for (const value of [
    "//outside.example",
    path + "?token=x",
    path.replace(".png", ".svg"),
    "data:image/png,abc",
  ])
    expect(avatarSource(value)).toBeNull();
  expect(privateAvatar(path, "/api/workspaces/1")).toBe(false);
});
it("uploads multipart, returning only the expected workspace URL", async () => {
  expect(
    await uploadAvatar(base, png, async (url, data) => {
      expect(url).toBe(base + "/avatars");
      expect(data.get("file")).toBe(png);
      return { avatar_url: path };
    }),
  ).toBe(path);
  await expect(
    uploadAvatar(base, png, async () => ({ avatar_url: path.replace("14/", "15/") })),
  ).rejects.toThrow();
});
it("only patches the avatar when changed or removed", () => {
  const profile = {
    id: 1,
    user_id: null,
    display_name: "Jo",
    is_active: true,
    notes: null, weekly_output_target: null,
    level: "editor",
    avatar_url: path,
  };
  const data = new FormData();
  data.set("display_name", "Jo");
  data.set("level", "editor");
  data.set("avatar_url", path);
  expect(catalogBody(data, "editors", profile)).toEqual({});
  data.set("avatar_url", "");
  expect(catalogBody(data, "editors", profile)).toEqual({ avatar_url: null });
});

const peep = "/peeps/v1/42.svg";
it("shows generated avatars everywhere and keeps other workspaces' uploads out", () => {
  expect(avatarSource(peep)).toBe(peep);
  expect(workspaceAvatar(peep, 14)).toBe(peep);
  expect(workspaceAvatar(path, 14)).toBe(path);
  expect(workspaceAvatar(path, 1)).toBeNull();
  expect(workspaceAvatar("/peeps/v1/999999.svg", 14)).toBeNull();
  expect([peep, path, "https://example.org/a.jpg", null].map(isPhoto)).toEqual([false, true, true, false]);
});
it("never sends an unchanged generated path, and resets with null", () => {
  const data = new FormData();
  data.set("display_name", "Jo");
  data.set("level", "editor");
  const editor = {
    id: 1,
    user_id: null,
    display_name: "Jo",
    is_active: true,
    notes: null,
    weekly_output_target: null,
    level: "editor",
    avatar_url: peep,
  };
  data.set("avatar_url", peep);
  expect(catalogBody(data, "editors", editor)).toEqual({});
  data.set("avatar_url", "");
  expect(catalogBody(data, "editors", editor)).toEqual({ avatar_url: null });
});
it("labels the picker by what the editor has now", () => {
  const picker = (original: string | null) =>
    renderToStaticMarkup(createElement(AvatarPicker, { base, original, ref: null }));
  expect(picker(peep)).toContain("Regenerate avatar");
  expect(picker(peep)).toContain("Upload photo");
  expect(picker(path)).toContain("Use generated avatar");
  expect(picker(path)).toContain("Change photo");
  expect(picker(null)).not.toContain("Regenerate avatar");
  expect(picker(null)).toContain("an avatar is generated");
});
