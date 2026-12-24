import posthog from "posthog-js";
import {
  isProductAnalyticsEnabled,
  monitoringProperties,
  parsePostHogConfig,
  productEventProperties,
  redactBrowserEvent,
  type MonitoringErrorCode,
} from "@/lib/monitoring/posthog-redact";
import type { ProductEvent } from "@/lib/monitoring/product-events";

const INITIALIZED = Symbol.for("vayu.monitoring.browser_initialized");
const REPORTED = Symbol.for("vayu.monitoring.browser_reported");

const config = parsePostHogConfig({
  token: process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN,
  host: process.env.NEXT_PUBLIC_POSTHOG_HOST,
});

function hasInitialized(): boolean {
  return Reflect.get(globalThis, INITIALIZED) === true;
}

if (config !== null && !hasInitialized()) {
  try {
    Reflect.set(globalThis, INITIALIZED, true);
    posthog.init(config.token, {
      api_host: config.host,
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
  } catch {
    // Monitoring is best effort and must never block app startup.
  }
}

function hasServerDigest(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const digest = Reflect.get(error, "digest");
  return typeof digest === "string" && digest.length > 0;
}

function claimReport(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return true;
  const existing: unknown = Reflect.get(globalThis, REPORTED);
  const reported: WeakSet<object> = existing instanceof WeakSet ? existing : new WeakSet();
  if (existing !== reported) Reflect.set(globalThis, REPORTED, reported);
  if (reported.has(error)) return false;
  reported.add(error);
  return true;
}

export function captureBrowserException(
  error: unknown,
  { code, route }: { code: MonitoringErrorCode; route?: string },
): void {
  if (config === null) return;
  try {
    if (hasServerDigest(error) || !claimReport(error)) return;
    posthog.captureException(
      error,
      monitoringProperties({ code, route, routeType: "render" }),
    );
  } catch {
    // Monitoring is best effort and must never break error UI.
  }
}

const analyticsEnabled = config !== null && isProductAnalyticsEnabled(process.env.NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED);

/**
 * Count a product event, e.g. `trackEvent({ event: "ad_assigned", role, route: pathname })`.
 * Does nothing unless PostHog is configured and analytics are turned on, and
 * never throws. Call it from event handlers and effects, not while rendering.
 */
export function trackEvent({ event, ...properties }: ProductEvent): void {
  if (!analyticsEnabled) return;
  try {
    posthog.capture(event, productEventProperties(event, properties));
  } catch {
    // Analytics are best effort and must never break the action they count.
  }
}
