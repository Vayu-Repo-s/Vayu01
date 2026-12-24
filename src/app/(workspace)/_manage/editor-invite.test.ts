import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as shared from "./shared";
import type { Editor } from "./model";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const dialogProps = vi.hoisted(() => ({
  onPointerDownOutside: undefined as undefined | ((e: { preventDefault: () => void }) => void),
  onEscapeKeyDown: undefined as undefined | ((e: { preventDefault: () => void }) => void),
}));

vi.mock("radix-ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("radix-ui")>();
  const PassThrough = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    ...actual,
    Dialog: {
      Root: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
        open ? createElement("div", { "data-dialog-open": "true" }, children) : null,
      Portal: PassThrough,
      Overlay: () => null,
      Content: ({
        children,
        onPointerDownOutside,
        onEscapeKeyDown,
      }: {
        children?: ReactNode;
        onPointerDownOutside?: (e: { preventDefault: () => void }) => void;
        onEscapeKeyDown?: (e: { preventDefault: () => void }) => void;
      }) => {
        dialogProps.onPointerDownOutside = onPointerDownOutside;
        dialogProps.onEscapeKeyDown = onEscapeKeyDown;
        return createElement("div", { role: "dialog" }, children);
      },
      Title: ({ children, className }: { children?: ReactNode; className?: string }) =>
        createElement("h2", { className }, children),
      Description: ({ children, className }: { children?: ReactNode; className?: string }) =>
        createElement("p", { className }, children),
      Close: ({ children, "aria-label": ariaLabel }: { children?: ReactNode; "aria-label"?: string }) =>
        createElement("button", { type: "button", "aria-label": ariaLabel }, children),
    },
  };
});

import {
  buildEditorInvitePayload,
  canInviteEditor,
  Catalog,
  createEditorInvite,
  createEditorWithOptionalInvite,
  InviteEditorModal,
  InviteLinkPanel,
} from "./catalog";

const TOKEN = "a".repeat(43);
const ORIGIN = "https://app.vayuagents.com";
const BASE = "/api/workspaces/7";

const editorFixture = (overrides: Partial<Editor> = {}): Editor => ({
  id: 42,
  display_name: "Karan",
  level: "editor",
  user_id: null,
  avatar_url: null,
  notes: null,
  weekly_output_target: null,
  is_active: true,
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("inline editor invites", () => {
  it("shows Invite only for active, unlinked editor rows", () => {
    expect(canInviteEditor(editorFixture({ is_active: true, user_id: null }))).toBe(true);
    expect(canInviteEditor(editorFixture({ is_active: true, user_id: "u1" }))).toBe(false);
    expect(canInviteEditor(editorFixture({ is_active: false, user_id: null }))).toBe(false);
    expect(canInviteEditor(editorFixture({ is_active: false, user_id: "u1" }))).toBe(false);

    vi.spyOn(shared, "useResource").mockReturnValue({
      data: {
        editors: [
          editorFixture({ id: 1, display_name: "Karan", is_active: true, user_id: null }),
          editorFixture({ id: 2, display_name: "Nia", is_active: true, user_id: "u2" }),
          editorFixture({ id: 3, display_name: "Old Ed", is_active: false, user_id: null }),
        ],
        products: [],
      },
      error: undefined,
      notice: null,
      reload: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(Catalog, { base: BASE, kind: "editors" }));
    expect(html.match(/aria-label="Invite /g)).toHaveLength(1);
    expect(html).toContain('aria-label="Invite Karan"');
    expect(html).not.toContain('aria-label="Invite Nia"');
    expect(html).not.toContain('aria-label="Invite Old Ed"');
    expect(html).toContain("@3xl:grid-cols-[minmax(0,1fr)_80px_90px_22rem]");
  });

  it("builds editor invite payloads through inviteBody with role locked to editor", () => {
    expect(buildEditorInvitePayload("  karan@vayu.test  ", 42)).toEqual({
      email: "karan@vayu.test",
      role: "editor",
      editor_id: 42,
    });
  });

  it("creates an editor without calling /invites when email is blank or whitespace", async () => {
    const request = vi.fn().mockResolvedValue({ editor: editorFixture() });
    const outcome = await createEditorWithOptionalInvite({
      base: BASE,
      payload: { display_name: "Karan", level: "editor" },
      email: "   ",
      origin: ORIGIN,
      request,
    });

    expect(outcome).toEqual({ kind: "created", editor: editorFixture() });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      `${BASE}/editors`,
      "POST",
      { display_name: "Karan", level: "editor" },
      undefined,
    );
  });

  it("creates an editor and immediately creates a linked invite when email is provided", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ editor: editorFixture({ id: 99, display_name: "Karan" }) })
      .mockResolvedValueOnce({ invite_path: `/invite#token=${TOKEN}` });

    const outcome = await createEditorWithOptionalInvite({
      base: BASE,
      payload: { display_name: "Karan", level: "editor" },
      email: " karan@vayu.test ",
      origin: ORIGIN,
      request,
    });

    expect(outcome).toEqual({
      kind: "invited",
      editor: editorFixture({ id: 99, display_name: "Karan" }),
      inviteUrl: `${ORIGIN}/invite#token=${TOKEN}`,
    });
    expect(request).toHaveBeenNthCalledWith(
      1,
      `${BASE}/editors`,
      "POST",
      { display_name: "Karan", level: "editor" },
      undefined,
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      `${BASE}/invites`,
      "POST",
      { email: "karan@vayu.test", role: "editor", editor_id: 99 },
      undefined,
    );
  });

  it("returns invite_failed with a friendly error when /invites fails after /editors succeeds", async () => {
    const conflictRequest = vi
      .fn()
      .mockResolvedValueOnce({ editor: editorFixture({ id: 55 }) })
      .mockRejectedValueOnce(
        new shared.ApiError("A pending invite already exists for this email or editor. Revoke it first.", 409),
      );
    const conflict = await createEditorWithOptionalInvite({
      base: BASE,
      payload: { display_name: "Karan", level: "editor" },
      email: "karan@vayu.test",
      origin: ORIGIN,
      request: conflictRequest,
    });
    expect(conflict).toEqual({
      kind: "invite_failed",
      editor: editorFixture({ id: 55 }),
      error: "A pending invite already exists for this email or editor. Revoke it first under Team → Members & invites.",
    });
    expect(conflictRequest).toHaveBeenCalledTimes(2);

    const networkRequest = vi
      .fn()
      .mockResolvedValueOnce({ editor: editorFixture({ id: 56 }) })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const network = await createEditorWithOptionalInvite({
      base: BASE,
      payload: { display_name: "Karan", level: "editor" },
      email: "karan@vayu.test",
      origin: ORIGIN,
      request: networkRequest,
    });
    expect(network).toEqual({
      kind: "invite_failed",
      editor: editorFixture({ id: 56 }),
      error: "Could not complete the request. Check your connection and try again.",
    });
  });

  it("retries or invites an existing editor via POST /invites only", async () => {
    const request = vi.fn().mockResolvedValue({ invite_path: `/invite#token=${TOKEN}` });
    const url = await createEditorInvite({
      base: BASE,
      email: "karan@vayu.test",
      editorId: 55,
      origin: ORIGIN,
      request,
    });
    expect(url).toBe(`${ORIGIN}/invite#token=${TOKEN}`);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      `${BASE}/invites`,
      "POST",
      { email: "karan@vayu.test", role: "editor", editor_id: 55 },
      undefined,
    );
  });

  it("renders InviteEditorModal form state, error state, and one-time Copy invite link state", () => {
    const formHtml = renderToStaticMarkup(
      createElement(InviteEditorModal, {
        editor: editorFixture({ id: 42, display_name: "Karan" }),
        email: "karan@vayu.test",
        onEmailChange: vi.fn(),
        link: "",
        copied: "",
        busy: false,
        notice: createElement("p", { role: "alert" }, "Workspace writes are paused."),
        onSubmit: vi.fn(),
        onCopy: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(formHtml).toContain("Invite Karan");
    expect(formHtml).toMatch(/<h2[^>]*wrap-anywhere[^>]*>Invite Karan<\/h2>/);
    expect(formHtml).toMatch(/<p[^>]*wrap-anywhere[^>]*>/);
    expect(formHtml).toContain('type="email"');
    expect(formHtml).toContain('autoComplete="off"');
    expect(formHtml).toContain('value="karan@vayu.test"');
    expect(formHtml).toContain("Create invite");
    expect(formHtml).toContain("Workspace writes are paused.");
    expect(formHtml).not.toContain("Copy invite link");

    const formOutside = { preventDefault: vi.fn() };
    const formEscape = { preventDefault: vi.fn() };
    dialogProps.onPointerDownOutside?.(formOutside);
    dialogProps.onEscapeKeyDown?.(formEscape);
    expect(formOutside.preventDefault).not.toHaveBeenCalled();
    expect(formEscape.preventDefault).not.toHaveBeenCalled();

    const linkUrl = `${ORIGIN}/invite#token=${TOKEN}`;
    const linkHtml = renderToStaticMarkup(
      createElement(InviteEditorModal, {
        editor: editorFixture({ id: 42, display_name: "Karan" }),
        email: "karan@vayu.test",
        onEmailChange: vi.fn(),
        link: linkUrl,
        copied: "Copied. Paste the link into WhatsApp or email.",
        busy: false,
        notice: null,
        onSubmit: vi.fn(),
        onCopy: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(linkHtml).toContain("Invite link ready");
    expect(linkHtml).toContain("shown once and expires in 7 days");
    expect(linkHtml).toContain(`value="${linkUrl}"`);
    expect(linkHtml).toContain("Copy invite link");
    expect(linkHtml).toContain("Copied. Paste the link into WhatsApp or email.");
    expect(linkHtml).toContain(">Done<");
    expect(linkHtml).not.toContain("Create invite");

    const linkOutside = { preventDefault: vi.fn() };
    const linkEscape = { preventDefault: vi.fn() };
    dialogProps.onPointerDownOutside?.(linkOutside);
    dialogProps.onEscapeKeyDown?.(linkEscape);
    expect(linkOutside.preventDefault).toHaveBeenCalledTimes(1);
    expect(linkEscape.preventDefault).toHaveBeenCalledTimes(1);

    const panelHtml = renderToStaticMarkup(
      createElement(InviteLinkPanel, {
        link: linkUrl,
        copied: "",
        onCopy: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );
    expect(panelHtml).toContain("shown once and expires in 7 days");
    expect(panelHtml).toContain(">Dismiss<");
  });
});
