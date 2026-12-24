import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Invitation } from "@/app/invite/accept-invite";
import { metadata as invite } from "@/app/invite/page";
import { metadata as join } from "@/app/join/page";
import { LoginForm } from "@/app/login/login-form";
import { metadata as login } from "@/app/login/page";
import { metadata as onboarding } from "@/app/onboarding/page";
import { isPeepPath } from "@/lib/avatars/peeps";
import { AccessCard, AccessStatus } from "./access";
import { ProductPreview } from "./product-preview";

vi.mock("@/app/login/actions", () => ({ signIn: vi.fn(), signUp: vi.fn(), signInWithGoogle: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

const branding = /vayu|lucide-wind/i;

describe("access pages", () => {
  it.each(["/", "/invite", "/join"])("renders sign in for %s without branding", (next) => {
    const html = renderToStaticMarkup(createElement(LoginForm, { next }));
    expect(html).toContain(">Sign in</h1>");
    expect(html).toContain('autoComplete="current-password"');
    expect(html).toContain(`name="next" value="${next}"`);
    expect(html.includes('href="/join"')).toBe(next !== "/join");
    expect(html).not.toMatch(branding);
  });
  it("renders invitations, the frame and placeholders without branding", () => {
    const card = { title: "Title", description: "Text", children: "Body" };
    const html = [
      createElement(Invitation, { email: null }),
      createElement(AccessCard, card),
      createElement(AccessStatus, null, "Loading…"),
    ]
      .map((element) => renderToStaticMarkup(element))
      .join("");
    expect(html).toContain('role="status"');
    expect(html).not.toMatch(branding);
    expect(JSON.stringify([login, join, invite, onboarding])).not.toMatch(branding);
  });
  it("keeps the preview decorative: hidden, unfocusable and limited to local portraits", () => {
    const html = renderToStaticMarkup(createElement(ProductPreview));
    expect(html).toMatch(/^<div[^>]*aria-hidden="true"/);
    expect(html).not.toMatch(/<(a|button|input|select|textarea|iframe|video)\b|tabindex/i);
    expect(html).toContain(">LivePal</span>");
    const portraits = Array.from(html.matchAll(/<img\b[^>]* src="([^"]+)"/g), (match) => match[1]);
    expect(portraits).toHaveLength(6);
    expect(new Set(portraits).size).toBe(6);
    expect(portraits.every(isPeepPath)).toBe(true);
    expect(html).not.toMatch(branding);
  });
});
