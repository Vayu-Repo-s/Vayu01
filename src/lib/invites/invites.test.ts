import { describe, expect, it } from "vitest";
import {
  acceptInviteSchema,
  createInviteArgs,
  createInviteSchema,
  INVITE_COLUMNS,
  inviteEmailSchema,
  inviteErrorResponse,
  invitePath,
  isInviteToken,
  MEMBER_COLUMNS,
  parseAcceptedInvite,
  parseCreatedInvite,
  parseRevokedInvite,
} from "./invites";

const TOKEN = "Abc_-0123456789abcdefghijklmnopqrstuvwxyzAB"; // 43 base64url characters
const list = (columns: string) => columns.split(",").map((column) => column.trim());

const CREATED = {
  id: 7,
  workspace_id: 10,
  email: "ivy@example.com",
  role: "editor",
  editor_id: 3,
  created_at: "2026-12-19T10:00:00+00:00",
  expires_at: "2026-12-26T10:00:00+00:00",
  invited_by: "user-1",
  token: TOKEN,
};

const ROW = {
  id: 7,
  workspace_id: 10,
  email: "ivy@example.com",
  role: "admin",
  editor_id: null,
  created_at: "2026-12-19T10:00:00+00:00",
  expires_at: "2026-12-26T10:00:00+00:00",
  invited_by: null,
  accepted_at: null,
  accepted_by: null,
  revoked_at: "2026-12-19T11:00:00+00:00",
  revoked_by: "user-1",
};

describe("selected columns", () => {
  it("never include the token or its hash", () => {
    expect(list(INVITE_COLUMNS)).not.toContain("token_hash");
    expect(list(INVITE_COLUMNS)).not.toContain("token");
    expect(INVITE_COLUMNS).not.toMatch(/token/);
  });

  it("have no duplicates", () => {
    expect(new Set(list(INVITE_COLUMNS)).size).toBe(list(INVITE_COLUMNS).length);
    expect(list(MEMBER_COLUMNS)).toEqual(["user_id", "role", "created_at"]);
  });
});

describe("inviteEmailSchema", () => {
  it("trims and lower-cases, as the database stores it", () => {
    expect(inviteEmailSchema.parse("  Ivy.Editor@Example.COM ")).toBe("ivy.editor@example.com");
  });

  it.each(["", "ivy", "ivy@", "@example.com", "ivy@example", "ivy @example.com", "a@b@example.com"])("refuses %j", (email) => {
    expect(inviteEmailSchema.safeParse(email).success).toBe(false);
  });

  it("refuses more than 320 characters", () => {
    expect(inviteEmailSchema.safeParse(`${"a".repeat(310)}@example.com`).success).toBe(false);
  });
});

describe("createInviteSchema", () => {
  it("takes an editor invite, with or without an editor profile", () => {
    expect(createInviteSchema.parse({ email: "Ivy@Example.com", role: "editor" })).toEqual({ email: "ivy@example.com", role: "editor" });
    expect(createInviteSchema.parse({ email: "ivy@example.com", role: "editor", editor_id: 3 })).toEqual({
      email: "ivy@example.com",
      role: "editor",
      editor_id: 3,
    });
  });

  it("takes an admin invite", () => {
    expect(createInviteSchema.parse({ email: "adam@example.com", role: "admin" })).toEqual({ email: "adam@example.com", role: "admin" });
  });

  it.each([
    ["an owner invite", { email: "a@example.com", role: "owner" }],
    ["no role", { email: "a@example.com" }],
    ["an admin with an editor profile", { email: "a@example.com", role: "admin", editor_id: 3 }],
    ["a bad editor id", { email: "a@example.com", role: "editor", editor_id: 0 }],
    ["a string editor id", { email: "a@example.com", role: "editor", editor_id: "3" }],
    ["an unknown field", { email: "a@example.com", role: "editor", token_hash: "x" }],
    ["a bad email", { email: "nope", role: "editor" }],
  ])("refuses %s", (_name, body) => {
    expect(createInviteSchema.safeParse(body).success).toBe(false);
  });
});

describe("createInviteArgs", () => {
  it("passes p_editor_id only when set", () => {
    expect(createInviteArgs({ workspaceId: 10, invite: { email: "a@example.com", role: "editor" } })).toEqual({
      p_workspace_id: 10,
      p_email: "a@example.com",
      p_role: "editor",
    });
    expect(createInviteArgs({ workspaceId: 10, invite: { email: "a@example.com", role: "editor", editor_id: 3 } })).toEqual({
      p_workspace_id: 10,
      p_email: "a@example.com",
      p_role: "editor",
      p_editor_id: 3,
    });
    expect(createInviteArgs({ workspaceId: 10, invite: { email: "a@example.com", role: "admin" } })).toEqual({
      p_workspace_id: 10,
      p_email: "a@example.com",
      p_role: "admin",
    });
  });
});

describe("tokens", () => {
  it("accepts exactly 43 base64url characters (32 bytes, no padding)", () => {
    expect(isInviteToken(TOKEN)).toBe(true);
    expect(isInviteToken(TOKEN.slice(1))).toBe(false);
    expect(isInviteToken(`${TOKEN}A`)).toBe(false);
    expect(isInviteToken(`${TOKEN.slice(1)}=`)).toBe(false);
    expect(isInviteToken(`${TOKEN.slice(1)}+`)).toBe(false);
    expect(isInviteToken(`${TOKEN.slice(1)}/`)).toBe(false);
  });

  it("acceptInviteSchema takes any token string (the route checks its shape)", () => {
    expect(acceptInviteSchema.safeParse({ token: TOKEN }).success).toBe(true);
    expect(acceptInviteSchema.safeParse({ token: "A".repeat(5000) }).success).toBe(true);
    expect(acceptInviteSchema.safeParse({ token: 1 }).success).toBe(false);
    expect(acceptInviteSchema.safeParse({}).success).toBe(false);
    expect(acceptInviteSchema.safeParse({ token: TOKEN, email: "a@example.com" }).success).toBe(false);
  });

  it("invitePath encodes the token into the accept page link", () => {
    expect(invitePath(TOKEN)).toBe(`/invite#token=${TOKEN}`);
    expect(invitePath("a b&c")).toBe("/invite#token=a%20b%26c");
  });
});

describe("RPC output parsers", () => {
  it("split the one-time token from the invite metadata", () => {
    const { token, ...invite } = CREATED;
    expect(parseCreatedInvite([CREATED])).toEqual({ invite, token });
  });

  it("refuse anything but exactly one well-formed row", () => {
    expect(parseCreatedInvite([])).toBeNull();
    expect(parseCreatedInvite([CREATED, CREATED])).toBeNull();
    expect(parseCreatedInvite(CREATED)).toBeNull();
    expect(parseCreatedInvite([{ ...CREATED, token: "short" }])).toBeNull();
    expect(parseCreatedInvite([{ ...CREATED, role: "owner" }])).toBeNull();
  });

  it("allow the nullable columns to be null", () => {
    expect(parseCreatedInvite([{ ...CREATED, editor_id: null, invited_by: null }])?.invite.editor_id).toBeNull();
    expect(parseRevokedInvite([ROW])).toEqual(ROW);
    expect(parseAcceptedInvite([{ workspace_id: 10, role: "editor", editor_id: null }])).toEqual({
      workspace_id: 10,
      role: "editor",
      editor_id: null,
    });
    expect(parseAcceptedInvite([{ workspace_id: 10, role: "owner", editor_id: 3 }])?.role).toBe("owner");
  });
});

describe("inviteErrorResponse", () => {
  const map = async (code: string, hint?: string) => {
    const response = inviteErrorResponse({ error: { code, message: "db error", hint }, fallbackMessage: "fallback" });
    const body: { error: { code: string; reason?: string; message: string } } = await response.json();
    return { status: response.status, ...body.error };
  };

  it.each([
    ["P0002", "workspace_not_found", 404, undefined],
    ["P0002", "invite_not_found", 404, undefined],
    ["P0002", "invite_invalid", 404, "invite_invalid"],
    ["55000", "invite_closed", 409, "invite_closed"],
    ["55000", "invite_editor_unavailable", 409, "invite_editor_unavailable"],
    ["55000", "editor_profile_exists", 409, "editor_profile_exists"],
    ["55000", undefined, 409, undefined],
    ["42501", "invite_owner_only", 403, "invite_owner_only"],
    ["42501", undefined, 403, undefined],
    ["22023", "invalid_email", 400, "invalid_email"],
    ["22023", "invalid_invite_role", 400, "invalid_invite_role"],
    ["22023", "invite_editor_role", 400, "invite_editor_role"],
    ["23505", undefined, 409, "invite_pending"],
    ["23503", undefined, 404, undefined],
    ["23514", "editor_archived", 422, "editor_archived"],
    ["23514", "editor_already_linked", 422, "editor_already_linked"],
    ["XX000", undefined, 500, undefined],
  ])("%s %s → %i", async (code, hint, status, reason) => {
    const result = await map(code, hint);
    expect(result.status).toBe(status);
    expect(result.reason).toBe(reason);
  });

  it("gives every unusable token the same message, never the database's", async () => {
    const result = await map("P0002", "invite_invalid");
    expect(result.message).toMatch(/invalid or has expired/);
    expect(result.message).not.toMatch(/db error/);
  });

  it("does not resolve Object.prototype keys as hints", async () => {
    expect((await map("55000", "constructor")).reason).toBeUndefined();
    expect((await map("42501", "toString")).reason).toBeUndefined();
  });
});
