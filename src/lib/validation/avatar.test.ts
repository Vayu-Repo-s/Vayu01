import { describe, expect, it } from "vitest";
import {
  AVATAR_FILE_NAME,
  avatarPath,
  avatarPathWorkspaceId,
  avatarUrlSchema,
  isExternalAvatarUrl,
  isForeignAvatarPath,
  normalizedUrlPath,
} from "./avatar";
import { httpsUrlSchema } from "./https-url";

const UUID = "0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";

describe("avatarUrlSchema", () => {
  it.each([
    "https://cdn.example.com/a.png",
    "https://cdn.example.com/api/users/a.png",
    "https://cdn.example.com/a%20b.png?x=%2F",
    `/api/workspaces/10/avatars/${UUID}.png`,
    `/api/workspaces/10/avatars/${UUID}.jpg`,
    `/api/workspaces/9007199254740991/avatars/${UUID}.webp`,
  ])("accepts %s", (value) => {
    expect(avatarUrlSchema.parse(` ${value} `)).toBe(value);
  });

  it.each([
    ["an http link", "http://cdn.example.com/a.png"],
    ["an svg avatar path", `/api/workspaces/10/avatars/${UUID}.svg`],
    ["an upper-case extension", `/api/workspaces/10/avatars/${UUID}.PNG`],
    ["an upper-case uuid", `/api/workspaces/10/avatars/${UUID.toUpperCase()}.png`],
    ["a loose uuid", "/api/workspaces/10/avatars/------------------------------------.png"],
    ["traversal", `/api/workspaces/10/avatars/../11/${UUID}.png`],
    ["a uuid workspace", `/api/workspaces/${UUID}/avatars/${UUID}.png`],
    ["workspace 0", `/api/workspaces/0/avatars/${UUID}.png`],
    ["a leading-zero workspace", `/api/workspaces/010/avatars/${UUID}.png`],
    ["a trailing suffix", `/api/workspaces/10/avatars/${UUID}.png?x=1`],
    ["a relative path", `api/workspaces/10/avatars/${UUID}.png`],
    ["a protocol-relative link", `//evil.example.com/api/workspaces/10/avatars/${UUID}.png`],
    ["NUL", "https://cdn.example.com/a\u0000.png"],
    ["javascript:", "javascript:alert(1)"],
    ["an absolute link to another workspace's avatar", `https://vayu.example.com/api/workspaces/11/avatars/${UUID}.png`],
    ["an absolute link to this workspace's avatar", `https://vayu.example.com/api/workspaces/10/avatars/${UUID}.png`],
    ["the app route in upper case", `https://vayu.example.com/API/Workspaces/11/avatars/${UUID}.png`],
    ["the app route with backslashes", `https://vayu.example.com\\api\\workspaces\\11\\avatars\\${UUID}.png`],
    ["the app route with %2f", `https://vayu.example.com/api%2Fworkspaces%2F11/avatars/${UUID}.png`],
    ["the app route with %5c", `https://vayu.example.com/api%5cworkspaces%5c11/avatars/${UUID}.png`],
    ["the app route behind a dot-dot segment", `https://vayu.example.com/x/../api/workspaces/11/avatars/${UUID}.png`],
  ])("rejects %s", (_label, value) => {
    expect(avatarUrlSchema.safeParse(value).success).toBe(false);
  });
});

// The same cases run against private.is_external_avatar_url in
// supabase/tests/database/editor_avatar_storage.test.sql.
const EXTERNAL_OK: readonly (readonly [string, string])[] = [
  ["an encoded digit in the path", "https://cdn.example.com/a%31.png"],
  ["encoded dots in the path", "https://cdn.example.com/a/%2E%2E/b.png"],
  ["encoded digits and letters in the query", "https://cdn.example.com/a.png?v=%31&k=%61pi"],
  ["the app route in the query only", "https://cdn.example.com/a.png?next=/api/workspaces/11/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["the app route in the fragment only", "https://cdn.example.com/a.png#/api/workspaces/11"],
  ["an encoded slash that does not form the route", "https://cdn.example.com/img%2Fapi.png"],
  ["a segment that only ends in api", "https://cdn.example.com/myapi/workspaces/a.png"],
  ["an encoded NUL kept as is", "https://cdn.example.com/a%00.png"],
  ["a legacy CDN path with api and workspaces apart", "https://cdn.example.com/api/images/workspaces/logo.png"],
  ["the workspaces route with no avatar", "https://example.com/api/workspaces"],
  ["a dot-dot that climbs out of the avatar route", "https://example.com/api/workspaces/12/avatars/../../x.png"],
  ["a nested path that mimics the route", "https://cdn.example.com/assets/api/workspaces/current/avatars/logo.png"],
  ["the route with a non-uuid file", "https://example.com/api/workspaces/12/avatars/foo.png"],
  ["the avatars folder itself", "https://example.com/api/workspaces/12/avatars"],
  ["a non-numeric workspace", "https://example.com/api/workspaces/0x0c/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["a prefix before the route", "https://example.com/x/api/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["another extension", "https://example.com/api/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.gif"],
];
const APP_ROUTE_IN_DISGUISE: readonly (readonly [string, string])[] = [
  ["an encoded letter forming api", "https://example.com/%61pi/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["encoded upper-case letters forming API", "https://example.com/%41PI/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["an encoded slash between api and workspaces", "https://example.com/api%2fworkspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["an upper-case encoded slash", "https://example.com/api%2Fworkspaces%2F1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["an encoded backslash", "https://example.com/api%5cworkspaces%5c1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["literal backslashes", "https://example.com\\api\\workspaces\\1\\avatars\\0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["doubled slashes", "https://example.com//api//workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["a dot segment", "https://example.com/api/./workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["a dot-dot segment", "https://example.com/api/x/../workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["upper case", "https://example.com/API/Workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["the root avatar route", "https://example.com/api/workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["an encoded letter and a dot segment", "https://example.com/%61pi/./workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["a dot-dot segment into the route", "https://example.com/api/x/../workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
  ["an encoded dot-dot segment", "https://example.com/x/%2E%2E/api/workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp"],
  ["a trailing slash", "https://example.com/api/workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.jpg/"],
  ["a leading-zero workspace", "https://example.com/api/workspaces/012/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png"],
];

describe("isExternalAvatarUrl", () => {
  it.each(EXTERNAL_OK)("accepts %s", (_label, value) => {
    expect(isExternalAvatarUrl(value)).toBe(true);
    expect(avatarUrlSchema.parse(value)).toBe(value);
  });

  it.each(APP_ROUTE_IN_DISGUISE)("refuses %s", (_label, value) => {
    expect(isExternalAvatarUrl(value)).toBe(false);
    expect(avatarUrlSchema.safeParse(value).success).toBe(false);
  });

  it("normalises only the path", () => {
    expect(normalizedUrlPath("https://h.example.com//a%2F%5cb\\c%00?q=%61#%62")).toBe("/a/b/c%00");
    expect(normalizedUrlPath("https://h.example.com")).toBe("/");
    expect(normalizedUrlPath("https://h.example.com?x=/api/workspaces/1")).toBe("/");
    expect(normalizedUrlPath("https://h.example.com/a/./b/../c/")).toBe("/a/c");
    expect(normalizedUrlPath("https://h.example.com/../../a/%2e%2E/b")).toBe("/b");
  });
  it("takes plain https links and refuses the app's own route", () => {
    expect(isExternalAvatarUrl("https://cdn.example.com/a.png")).toBe(true);
    expect(isExternalAvatarUrl(`https://vayu.example.com/api/workspaces/10/avatars/${UUID}.png`)).toBe(false);
    expect(isExternalAvatarUrl(`/api/workspaces/10/avatars/${UUID}.png`)).toBe(false);
  });
});

describe("avatar path helpers", () => {
  it("builds and reads back a path", () => {
    const path = avatarPath({ workspaceId: 42, fileName: `${UUID}.webp` });
    expect(path).toBe(`/api/workspaces/42/avatars/${UUID}.webp`);
    expect(avatarPathWorkspaceId(path)).toBe(42);
    expect(avatarPathWorkspaceId("https://cdn.example.com/a.png")).toBeNull();
    expect(avatarPathWorkspaceId(null)).toBeNull();
    expect(avatarPathWorkspaceId(`/api/workspaces/99999999999999999/avatars/${UUID}.png`)).toBeNull();
  });

  it("flags only another workspace's path as foreign", () => {
    expect(isForeignAvatarPath({ value: `/api/workspaces/11/avatars/${UUID}.png`, workspaceId: 10 })).toBe(true);
    expect(isForeignAvatarPath({ value: `/api/workspaces/10/avatars/${UUID}.png`, workspaceId: 10 })).toBe(false);
    expect(isForeignAvatarPath({ value: "https://cdn.example.com/a.png", workspaceId: 10 })).toBe(false);
    expect(isForeignAvatarPath({ value: null, workspaceId: 10 })).toBe(false);
  });

  it("matches only server-made file names", () => {
    expect(AVATAR_FILE_NAME.test(`${UUID}.png`)).toBe(true);
    expect(AVATAR_FILE_NAME.test(`../${UUID}.png`)).toBe(false);
    expect(AVATAR_FILE_NAME.test(`${UUID}.gif`)).toBe(false);
  });
});

describe("httpsUrlSchema", () => {
  it("rejects NUL, which Postgres text can't hold", () => {
    expect(httpsUrlSchema.safeParse("https://cdn.example.com/a\u0000b").success).toBe(false);
    expect(httpsUrlSchema.safeParse("https://cdn.example.com/ab").success).toBe(true);
  });
});
