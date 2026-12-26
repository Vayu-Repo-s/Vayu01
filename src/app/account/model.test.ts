import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { canPromote, confirmed, exitDestination, proofFor } from "./model";
import { Blockers } from "./view";
import { workspaceVerificationGate } from "../(workspace)/workspace-guard.model";
import type { WorkspaceSummary } from "@/lib/workspaces/selection";
import { DeleteForm, exitWorkspace } from "./deletion";
import { problem } from "../(workspace)/_manage/model";

describe("lifecycle controls", () => {
  it("matches workspace names exactly and accepts email case differences", () => {
    expect(confirmed("workspace", "Studio", "Studio")).toBe(true);
    expect(confirmed("workspace", "studio", "Studio")).toBe(false);
    expect(confirmed("workspace", "Studio ", "Studio")).toBe(false);
    expect(confirmed("account", " A@B.com ", "a@b.com")).toBe(true);
    expect(confirmed("account", "", "")).toBe(false);
  });

  it("only permits a Primary Admin to promote an Admin", () => {
    expect(canPromote(true, "admin")).toBe(true);
    expect(canPromote(false, "admin")).toBe(false);
    expect(canPromote(true, "editor")).toBe(false);
    expect(canPromote(true, "owner")).toBe(false);
  });

  it("uses onboarding only after the last workspace", () => {
    expect(exitDestination(null)).toBe("/onboarding");
    expect(exitDestination(42)).toBe("/");
  });

  it("broadcasts removal for the final membership and a normal switch otherwise", () => {
    const removed: WorkspaceSummary = { id: 6, role: "owner", name: "Studio" };
    const next: WorkspaceSummary = { id: 9, role: "editor", name: "Other" };
    const setItem = vi.fn();
    const replace = vi.fn();
    vi.stubGlobal("BroadcastChannel", undefined);
    vi.stubGlobal("window", { localStorage: { setItem }, location: { replace } });
    try {
      exitWorkspace({ next_workspace_id: null }, removed, [removed]);
      expect(JSON.parse(setItem.mock.lastCall?.[1])).toEqual({
        kind: "workspace_removed", workspaceId: 6, nonce: expect.any(String),
      });
      expect(replace).toHaveBeenCalledWith("/onboarding");
      exitWorkspace({ next_workspace_id: 9 }, removed, [removed, next]);
      expect(JSON.parse(setItem.mock.lastCall?.[1])).toMatchObject({
        kind: "workspace_switched", workspaceId: 9, role: "editor", destination: "/",
      });
      expect(replace).toHaveBeenLastCalledWith("/");
    } finally {
      workspaceVerificationGate.markVerified();
      vi.unstubAllGlobals();
    }
  });

  it("explains each blocker and omits billing details without a payer blocker", () => {
    const sole = [{ id: 1, name: "Studio" }];
    const html = renderToStaticMarkup(createElement(Blockers, { blockers: { sole_owner_workspaces: sole, active_billing_workspaces: [] } }));
    expect(html).toContain("Studio");
    expect(html).toContain("Team");
    expect(html).not.toContain("Billing");
    const payer = renderToStaticMarkup(createElement(Blockers, { blockers: { sole_owner_workspaces: [], active_billing_workspaces: sole } }));
    expect(payer).toContain("Cancel your subscription");
    expect(payer).toContain("current period ends");
  });

  it("handles recent sessions, password accounts and Google verification", () => {
    const render = (has_password: boolean, recent_auth_ok: boolean) => renderToStaticMarkup(
      createElement(DeleteForm, {
        target: { kind: "account", beforeExit: vi.fn(), onBlocked: vi.fn() },
        action: { busy: false, run: vi.fn(), clear: vi.fn(), notice: null },
        status: { email: "a@b.com", can_delete: true, has_password, recent_auth_ok,
          blockers: { sole_owner_workspaces: [], active_billing_workspaces: [] } },
      }),
    );
    expect(proofFor({ has_password: false, recent_auth_ok: true })).toBe("recent");
    expect(render(true, true)).not.toContain("Current password");
    expect(render(true, false)).toContain("Current password");
    expect(render(false, false)).toContain("/login?next=/account");
    expect(render(false, false)).not.toContain("Delete my account");
    expect(problem(403, { reason: "password_incorrect" })).toContain("incorrect");
    expect(problem(409, { reason: "billing_changed" })).toContain("try again");
    expect(problem(429, { reason: "password_throttled" })).toContain("Wait");
  });
});
