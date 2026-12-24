import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockInit = vi.hoisted(() => vi.fn());
const mockCaptureException = vi.hoisted(() => vi.fn());
const mockCapture = vi.hoisted(() => vi.fn());

vi.mock("posthog-js", () => ({
  default: {
    init: mockInit,
    captureException: mockCaptureException,
    capture: mockCapture,
  },
}));

const VALID_TOKEN = "phc_" + "a".repeat(32);
const VALID_HOST = "https://us.i.posthog.com";
const INITIALIZED = Symbol.for("vayu.monitoring.browser_initialized");
const REPORTED = Symbol.for("vayu.monitoring.browser_reported");

const savedToken = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
const savedHost = process.env.NEXT_PUBLIC_POSTHOG_HOST;

function resetMonitoringGlobals() {
  Reflect.deleteProperty(globalThis, INITIALIZED);
  Reflect.deleteProperty(globalThis, REPORTED);
}

beforeEach(() => {
  vi.resetModules();
  mockInit.mockReset();
  mockCaptureException.mockReset();
  mockCapture.mockReset();
  resetMonitoringGlobals();
  delete process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
  delete process.env.NEXT_PUBLIC_POSTHOG_HOST;
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (savedToken === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
  else process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = savedToken;
  if (savedHost === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_HOST;
  else process.env.NEXT_PUBLIC_POSTHOG_HOST = savedHost;
  resetMonitoringGlobals();
});

describe("instrumentation-client PostHog setup", () => {
  it("is a complete no-op when unconfigured or invalid", async () => {
    const mod = await import("./instrumentation-client");
    mod.captureBrowserException(new Error("boom"), { code: "browser_segment_error", route: "/editors/7" });
    expect(mockInit).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();

    vi.resetModules();
    resetMonitoringGlobals();
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = "phx_" + "b".repeat(32);
    process.env.NEXT_PUBLIC_POSTHOG_HOST = VALID_HOST;
    const modPersonal = await import("./instrumentation-client");
    modPersonal.captureBrowserException(new Error("boom"), { code: "browser_global_error", route: "/" });
    expect(mockInit).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();

    vi.resetModules();
    resetMonitoringGlobals();
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = VALID_TOKEN;
    process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://evil.example.com";
    await import("./instrumentation-client");
    expect(mockInit).not.toHaveBeenCalled();
  });

  it("initializes posthog-js once with strict privacy and explicit exception capture config", async () => {
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = VALID_TOKEN;
    process.env.NEXT_PUBLIC_POSTHOG_HOST = VALID_HOST;

    const { redactBrowserEvent } = await import("@/lib/monitoring/posthog-redact");
    await import("./instrumentation-client");
    // Re-importing in the same runtime does not initialize twice.
    vi.resetModules();
    await import("./instrumentation-client");

    expect(mockInit).toHaveBeenCalledTimes(1);
    expect(mockInit).toHaveBeenCalledWith(VALID_TOKEN, {
      api_host: VALID_HOST,
      before_send: redactBrowserEvent,
      capture_exceptions: {
        capture_unhandled_errors: true,
        capture_unhandled_rejections: true,
        capture_console_errors: false,
      },
      person_profiles: "never",
      persistence: "memory",
      disable_persistence: true,
      autocapture: false,
      rageclick: false,
      capture_pageview: false,
      capture_pageleave: false,
      capture_performance: false,
      capture_heatmaps: false,
      capture_dead_clicks: false,
      save_referrer: false,
      save_campaign_params: false,
      disable_capture_url_hashes: true,
      disable_session_recording: true,
      disable_surveys: true,
      disable_product_tours: true,
      disable_conversations: true,
      disable_web_experiments: true,
      disable_external_dependency_loading: true,
      advanced_disable_flags: true,
      advanced_disable_toolbar_metrics: true,
    });
  });

  it("skips server digest errors, deduplicates repeated error instances, and sanitizes routes", async () => {
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = VALID_TOKEN;
    process.env.NEXT_PUBLIC_POSTHOG_HOST = VALID_HOST;

    const { captureBrowserException } = await import("./instrumentation-client");

    const serverError = Object.assign(new Error("secret db detail"), { digest: "abc123" });
    captureBrowserException(serverError, { code: "browser_segment_error", route: "/editors/42?foo=bar" });
    expect(mockCaptureException).not.toHaveBeenCalled();

    const clientError = new Error("client failure");
    captureBrowserException(clientError, { code: "browser_segment_error", route: "/editors/42?foo=bar" });
    captureBrowserException(clientError, { code: "browser_segment_error", route: "/editors/42?foo=bar" });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(clientError, {
      error_code: "browser_segment_error",
      route: "/editors/[id]",
      route_type: "render",
    });

    // Empty digest does not suppress a client error.
    const emptyDigestError = Object.assign(new Error("client"), { digest: "" });
    captureBrowserException(emptyDigestError, { code: "browser_global_error", route: "/login" });
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenLastCalledWith(emptyDigestError, {
      error_code: "browser_global_error",
      route: "/login",
      route_type: "render",
    });
  });

  it("swallows SDK errors so fallback UI never crashes", async () => {
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = VALID_TOKEN;
    process.env.NEXT_PUBLIC_POSTHOG_HOST = VALID_HOST;
    mockCaptureException.mockImplementation(() => {
      throw new Error("sdk exploded");
    });

    const { captureBrowserException } = await import("./instrumentation-client");
    expect(() =>
      captureBrowserException(new Error("ui"), { code: "browser_global_error", route: "/" }),
    ).not.toThrow();
  });
});

describe("trackEvent", () => {
  const load = async (enabled: string | undefined) => {
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = VALID_TOKEN;
    process.env.NEXT_PUBLIC_POSTHOG_HOST = VALID_HOST;
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED", enabled);
    return import("./instrumentation-client");
  };

  it("is a no-op when PostHog is unconfigured", async () => {
    const { trackEvent } = await import("./instrumentation-client");
    trackEvent({ event: "ad_assigned", role: "owner" });
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("sends the event with safe properties only", async () => {
    const { trackEvent } = await load("true");
    const extra = { event: "feedback_submitted" as const, role: "editor" as const, route: "/editors/42?q=x", kind: "bug" as const, message: "secret" };
    trackEvent(extra);
    expect(mockCapture.mock.calls).toEqual([["feedback_submitted", { role: "editor", route: "/editors/[id]", kind: "bug" }]]);
  });

  it.each([undefined, "", "false", "1"])("sends nothing when the opt-in is %j, while error reports continue", async (enabled) => {
    const { trackEvent, captureBrowserException } = await load(enabled);
    trackEvent({ event: "ad_assigned" });
    captureBrowserException(new Error("boom"), { code: "browser_segment_error" });
    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it("never throws", async () => {
    mockCapture.mockImplementation(() => {
      throw new Error("sdk exploded");
    });
    const { trackEvent } = await load("true");
    expect(() => trackEvent({ event: "walkthrough_completed" })).not.toThrow();
  });
});
