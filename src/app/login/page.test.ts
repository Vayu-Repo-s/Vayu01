import { isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAUTH_FAILURE_MESSAGES } from "@/lib/auth/oauth-failure";
import { signInWithGoogle } from "./actions";
import LoginPage from "./page";

const mocks = vi.hoisted(() => ({
  googleEnabled: false,
  googlePending: false,
  googleState: { kind: "idle" } as unknown,
  emailPending: false,
  emailState: { kind: "idle" } as unknown,
  events: [] as string[],
}));

vi.mock("@/lib/auth/google", () => ({
  isGoogleSignInEnabled: () => {
    mocks.events.push("isGoogleSignInEnabled");
    return mocks.googleEnabled;
  },
}));

vi.mock("./actions", () => ({
  signIn: vi.fn(),
  signUp: vi.fn(),
  signInWithGoogle: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useActionState: (
      action: unknown,
      initialState: unknown,
    ): [unknown, (payload: FormData) => void, boolean] => {
      if (action === signInWithGoogle) {
        return [mocks.googleState ?? initialState, () => {}, mocks.googlePending];
      }
      return [mocks.emailState ?? initialState, () => {}, mocks.emailPending];
    },
  };
});

beforeEach(() => {
  mocks.googleEnabled = false;
  mocks.googlePending = false;
  mocks.googleState = { kind: "idle" };
  mocks.emailPending = false;
  mocks.emailState = { kind: "idle" };
  mocks.events = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function renderLoginPage(searchParams: Record<string, string | string[] | undefined>) {
  const resolved = Promise.resolve(searchParams).then((value) => {
    mocks.events.push("searchParamsAwaited");
    return value;
  });
  const page = LoginPage({
    params: Promise.resolve({}),
    searchParams: resolved,
  });
  if (!isValidElement<{ children: ReactElement }>(page)) {
    throw new Error("Expected Suspense element from LoginPage");
  }
  const access = page.props.children;
  if (typeof access.type !== "function") {
    throw new Error("Expected async Access component inside Suspense");
  }
  const result = await (access.type as (props: unknown) => Promise<ReactElement>)(access.props);
  return { element: result, html: renderToStaticMarkup(result) };
}

function formsOf(html: string): string[] {
  return [...html.matchAll(/<form\b[\s\S]*?<\/form>/g)].map((match) => match[0]);
}

describe("/login initial mode", () => {
  it("opens on Create your account when mode=signup", async () => {
    const { element, html } = await renderLoginPage({ mode: "signup" });
    expect(element.key).toBe("signup");
    expect(html).toContain("Create your account");
    expect(html).toContain("Create account");
    expect(html).toContain("Already have an account?");
    expect(html).toContain("Sign in");
    expect(html).toContain('autoComplete="new-password"');
    expect(html).not.toContain("Forgot password?");
  });

  it("preserves safe next handling with mode=signup", async () => {
    const { html } = await renderLoginPage({ mode: "signup", next: "/join" });
    expect(html).toContain("Create your account");
    expect(html).toContain('name="next" value="/join"');
    expect(html).toContain("enter your workspace admin code");
  });

  it("falls back to / when next is unsafe with mode=signup", async () => {
    const { html } = await renderLoginPage({ mode: "signup", next: "//evil.example" });
    expect(html).toContain("Create your account");
    expect(html).toContain('name="next" value="/"');
  });

  it.each([
    ["omitted", {}],
    ["signin", { mode: "signin" }],
    ["unknown string", { mode: "register" }],
    ["different casing", { mode: "SIGNUP" }],
    ["empty string", { mode: "" }],
    ["repeated query param array", { mode: ["signup", "signin"] }],
  ])("opens on Sign in when mode is %s", async (_label, searchParams) => {
    const { element, html } = await renderLoginPage(searchParams);
    expect(element.key).toBe("signin");
    expect(html).toContain("Sign in");
    expect(html).not.toContain("Create your account");
    expect(html).toContain("Forgot password?");
    expect(html).toContain("Sign up");
    expect(html).toContain('autoComplete="current-password"');
  });
});

describe("/login Continue with Google", () => {
  it("hides the Google button and divider when disabled", async () => {
    mocks.googleEnabled = false;
    const { html } = await renderLoginPage({ mode: "signin" });
    expect(html).not.toContain("Continue with Google");
    expect(html).not.toContain('role="separator"');
    expect(formsOf(html)).toHaveLength(1);
    expect(mocks.events).toEqual(["searchParamsAwaited", "isGoogleSignInEnabled"]);
  });

  it.each(["signin", "signup"] as const)(
    "renders a separate same-tab Google form with approved branding in %s mode",
    async (mode) => {
      mocks.googleEnabled = true;
      const { html } = await renderLoginPage({ mode, next: "/invite" });
      expect(mocks.events).toEqual(["searchParamsAwaited", "isGoogleSignInEnabled"]);

      const forms = formsOf(html);
      expect(forms).toHaveLength(2);
      const [googleForm, emailForm] = forms;

      expect(googleForm).toContain("Continue with Google");
      expect(googleForm).toContain('name="next" value="/invite"');
      expect(googleForm).not.toContain("required");
      expect(googleForm).not.toContain('type="email"');
      expect(googleForm).not.toContain('type="password"');
      expect(googleForm).not.toContain('target="_blank"');
      expect(googleForm).toContain('aria-hidden="true"');
      expect(googleForm).toContain('focusable="false"');
      expect(googleForm).toContain("#EA4335");
      expect(googleForm).toContain("#4285F4");
      expect(googleForm).toContain("#FBBC05");
      expect(googleForm).toContain("#34A853");

      expect(html).toContain('role="separator"');
      expect(emailForm).toContain('name="next" value="/invite"');
      expect(emailForm).toContain('type="email"');
      expect(emailForm).toContain('type="password"');
      expect(emailForm).toContain('aria-label="Show password"');
      expect(emailForm).toContain('aria-controls="password"');
    },
  );

  it.each(["/invite", "/join"])(
    "carries %s in the Google form next field",
    async (next) => {
      mocks.googleEnabled = true;
      const { html } = await renderLoginPage({ next });
      const [googleForm] = formsOf(html);
      expect(googleForm).toContain(`name="next" value="${next}"`);
    },
  );

  it("sanitizes unsafe next in the Google form", async () => {
    mocks.googleEnabled = true;
    const { html } = await renderLoginPage({ next: "//evil.example" });
    const [googleForm] = formsOf(html);
    expect(googleForm).toContain('name="next" value="/"');
  });

  it("disables the Google button and hides stale errors while pending", async () => {
    mocks.googleEnabled = true;
    mocks.googlePending = true;
    const { html } = await renderLoginPage({ error: "google_cancelled" });
    const [googleForm] = formsOf(html);
    expect(googleForm).toContain("disabled");
    expect(googleForm).toContain('aria-busy="true"');
    expect(html).not.toContain(OAUTH_FAILURE_MESSAGES.google_cancelled);
    expect(html).not.toContain('role="alert"');
  });

  it.each(["google_cancelled", "google_failed"] as const)(
    "displays mapped message for known error=%s",
    async (code) => {
      mocks.googleEnabled = true;
      const { element, html } = await renderLoginPage({ error: code });
      expect(element.key).toBe(`signin:${code}`);
      expect(html).toContain('role="alert"');
      expect(html).toContain(OAUTH_FAILURE_MESSAGES[code]);
    },
  );

  it.each([
    ["unknown code", "provider_raw_secret"],
    ["repeated array", ["google_cancelled", "other"]],
    ["empty string", ""],
  ])("ignores %s error param without rendering raw value", async (_label, error) => {
    mocks.googleEnabled = true;
    const { element, html } = await renderLoginPage({ error });
    expect(element.key).toBe("signin");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("provider_raw_secret");
  });

  it("hides Google button and divider on the check-email step", async () => {
    mocks.googleEnabled = true;
    mocks.emailState = { kind: "check-email", email: "editor@vayu.test" };
    const { html } = await renderLoginPage({ mode: "signup" });
    expect(html).toContain("Check editor@vayu.test for a confirmation link");
    expect(html).not.toContain("Continue with Google");
    expect(html).not.toContain('role="separator"');
  });

  it("shows a Google server-action error even before client hydration (lastAttempt is null)", async () => {
    mocks.googleEnabled = true;
    mocks.googleState = { kind: "error", message: OAUTH_FAILURE_MESSAGES.google_failed };
    const { html } = await renderLoginPage({ mode: "signin" });
    expect(html).toContain('role="alert"');
    expect(html).toContain(OAUTH_FAILURE_MESSAGES.google_failed);
  });
});

it("confirms permanent deletion only for the account return path", async () => {
  const message = "Your account has been permanently deleted.";
  expect((await renderLoginPage({ deleted: "account" })).html).toContain(message);
  expect((await renderLoginPage({ deleted: "workspace" })).html).not.toContain(message);
});
