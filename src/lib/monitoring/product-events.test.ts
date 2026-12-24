import type { CaptureResult } from "posthog-js";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { LIBRARY_COLUMN_TYPES } from "@/lib/validation/creative-library";
import { FEEDBACK_KINDS } from "@/lib/validation/feedback";
import { WALKTHROUGH_STEPS } from "@/lib/validation/walkthrough";
import { isProductAnalyticsEnabled, productEventProperties, redactBrowserEvent, redactServerEvent } from "./posthog-redact";
import { isProductEventName, PRODUCT_EVENT_ENUMS, PRODUCT_EVENTS, type ProductEvent } from "./product-events";

const TOKEN = `phc_${"a".repeat(43)}`;
const ID = "0192f0c4-7e1a-7c3b-9d2e-1a2b3c4d5e6f";
const EVENT_ID = "0192f0c4-7e1a-7c3b-9d2e-ffffffffffff";
const names = Object.keys(PRODUCT_EVENTS).filter(isProductEventName);

/** Allowed names with values that must not pass, next to properties that are never allowed. */
const HOSTILE = {
  role: "owner of Acme",
  kind: "my secret idea",
  column_type: "text; drop",
  step: 3,
  source: "https://app.example.com/?q=secret",
  has_filters: "secret",
  has_search: 1200.5,
  message: "secret feedback",
  search: "secret",
  email: "person@client.example",
  user_id: ID,
  workspace_id: 12,
  workspace_name: "secret",
  ad_name: "secret",
  spend: 987654.32,
  roas: 2.5,
  $current_url: "https://app.example.com/invite#token=secret",
  $pathname: "/secret",
  $referrer: "https://mail.example/secret",
  $session_id: ID,
  $ip: "203.0.113.9",
  $set: { email: "person@client.example" },
};

const captured = (event: string, properties: Record<string, unknown> = {}): CaptureResult => ({
  uuid: EVENT_ID,
  event,
  properties: { ...HOSTILE, token: TOKEN, distinct_id: ID, $lib: "web", $lib_version: "1.467.8", ...properties },
  $set: { email: "person@client.example" },
  $set_once: { email: "person@client.example" },
});
const always = { token: TOKEN, distinct_id: ID, $lib: "web", $lib_version: "1.467.8", $process_person_profile: false, $geoip_disable: true };

beforeEach(() => vi.stubEnv("NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED", "true"));
afterEach(() => vi.unstubAllEnvs());

describe("product events", () => {
  it("lists the words the rest of the app uses", () => {
    expect(PRODUCT_EVENT_ENUMS.kind).toEqual(FEEDBACK_KINDS);
    expect(PRODUCT_EVENT_ENUMS.column_type).toEqual(LIBRARY_COLUMN_TYPES);
    expect(new Set(PRODUCT_EVENT_ENUMS.step)).toEqual(new Set(Object.values(WALKTHROUGH_STEPS).flat()));
  });

  it.each(names)("%s drops every value that isn't a listed word or flag", (event) => {
    expect(redactBrowserEvent(captured(event))).toEqual({ uuid: EVENT_ID, event, properties: always });
  });

  it("keeps exactly the allowed properties", () => {
    const safe = redactBrowserEvent(
      captured("creative_library_filtered", { role: "editor", route: "/editors/42?q=secret", has_filters: true, has_search: false, app_env: "production", app_release: "a1b2c3d" }),
    );
    expect(safe).toEqual({
      uuid: EVENT_ID,
      event: "creative_library_filtered",
      properties: { ...always, role: "editor", route: "/editors/[id]", has_filters: true, has_search: false, app_env: "production", app_release: "a1b2c3d" },
    });
  });

  it("drops a valid property the event doesn't list", () => {
    expect(productEventProperties("walkthrough_completed", { step: "add_editors", kind: "bug", source: "page", role: "admin" })).toEqual({ role: "admin" });
    expect(productEventProperties("feedback_submitted", { kind: "bug", message: "secret" })).toEqual({ kind: "bug" });
  });

  it.each(["toString", "__proto__", "constructor", "ad_assigned ", "AD_ASSIGNED", "$pageview", ""])("drops an event named %j", (event) => {
    expect(redactBrowserEvent(captured(event))).toBeNull();
  });

  it("needs the project token and the SDK's anonymous id", () => {
    expect(redactBrowserEvent(captured("ad_assigned", { distinct_id: "person@client.example" }))).toBeNull();
    expect(redactBrowserEvent(captured("ad_assigned", { token: "phx_secret" }))).toBeNull();
  });

  it.each([undefined, "", "false", "1"])("is dropped when the opt-in is %j, while errors still pass", (enabled) => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED", enabled);
    expect(redactBrowserEvent(captured("ad_assigned"))).toBeNull();
    expect(redactBrowserEvent(captured("$exception", { $exception_list: [{ type: "TypeError", value: "secret" }] }))).not.toBeNull();
  });

  it("is never sent by the server", () => {
    expect(redactServerEvent({ distinctId: ID, event: "ad_assigned", properties: {} })).toBeNull();
  });

  it("types each event with its own properties", () => {
    expectTypeOf<{ event: "feedback_submitted"; kind: "bug" }>().toExtend<ProductEvent>();
    expectTypeOf<{ event: "feedback_submitted"; kind: "praise" }>().not.toExtend<ProductEvent>();
    expectTypeOf<{ event: "page_viewed" }>().not.toExtend<ProductEvent>();
  });
});

describe("isProductAnalyticsEnabled", () => {
  it.each(["true", "TRUE", " true "])("is on for %j", (value) => expect(isProductAnalyticsEnabled(value)).toBe(true));
  it.each([undefined, "", " ", "false", "FALSE", "1", "yes", "ture"])("is off for %j", (value) => expect(isProductAnalyticsEnabled(value)).toBe(false));
});
