/**
 * The only shapes in which anything may leave the app for PostHog: an error,
 * or (browser only) a product event named in `product-events.ts`.
 *
 * `redactBrowserEvent` is the browser's `before_send` and `redactServerEvent`
 * the server's `beforeSend`. Both build a new event from an allowlist and
 * never copy what the SDK or a caller put on it, so a new SDK property, a
 * request detail or a financial field can't slip through. Anything else, or
 * anything that can't be made safe, is dropped (null).
 *
 * Error messages are removed: they can quote rows, links and tokens. What is
 * left is the error's type, its stack (code locations only), a fixed code and
 * the route's shape.
 *
 * Pure and safe to import from client and server code. Types only from the SDKs.
 */
import type { CaptureResult } from "posthog-js";
import type { EventMessage } from "posthog-node";
import { isProductAnalyticsEnabled } from "./posthog-config";
import {
  isProductEventName,
  PRODUCT_EVENT_ENUMS,
  PRODUCT_EVENT_ROLES,
  PRODUCT_EVENTS,
  type ProductEventName,
} from "./product-events";

export { isProductAnalyticsEnabled, parsePostHogConfig, parsePostHogHost, POSTHOG_HOSTS, type PostHogConfig, type PostHogHost } from "./posthog-config";

/** Where an error was caught. Add a value here before using it. */
export const MONITORING_ERROR_CODES = [
  // browser
  "browser_unhandled",
  "browser_global_error",
  "browser_segment_error",
  // server
  "server_request_error",
  "server_database_error",
  "sync_failed",
  "sync_bookkeeping_failed",
  "sync_hydration_failed",
  "sync_classification_failed",
  "csv_import_failed",
  "billing_checkout_failed",
  "billing_provider_failed",
  "billing_webhook_failed",
  "billing_subscription_unmatched",
  "zernio_account_problem",
  "zernio_connect_failed",
  "zernio_disconnect_failed",
  "pending_cleanup_failed",
] as const;
export type MonitoringErrorCode = (typeof MONITORING_ERROR_CODES)[number];

export const MONITORING_ROUTE_TYPES = ["render", "route", "action", "proxy"] as const;
export type MonitoringRouteType = (typeof MONITORING_ROUTE_TYPES)[number];

export const MONITORING_ENVIRONMENTS = ["production", "preview", "development", "test"] as const;
export type MonitoringEnvironment = (typeof MONITORING_ENVIRONMENTS)[number];

export type MonitoringContext = {
  code: MonitoringErrorCode;
  /** A pathname or a Next.js route pattern. Only its static segments are kept. */
  route?: string;
  routeType?: MonitoringRouteType;
  environment?: MonitoringEnvironment;
  /** A git commit SHA. */
  release?: string;
};

type SafeFrame = {
  platform: "node:javascript" | "web:javascript";
  filename: string;
  function: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
};
type SafeException = {
  type: string;
  value: string;
  mechanism: { handled: boolean; type: "generic"; synthetic: boolean };
  stacktrace?: { type: "raw"; frames: SafeFrame[] };
};
type SafeProperties = Record<string, string | boolean | SafeException[]>;

export const REDACTED_MESSAGE = "[message removed]";
const FALLBACK_TYPE = "Error";
const MAX_EXCEPTIONS = 5;
const MAX_FRAMES = 50;

/** Every static path segment of the app; a test checks it against `src/app`. */
export const STATIC_ROUTE_SEGMENTS: ReadonlySet<string> = new Set([
  "accept",
  "account",
  "accounts",
  "ad-tree",
  "ads",
  "api",
  "assign",
  "auth",
  "avatars",
  "billing",
  "briefs",
  "callback",
  "cells",
  "checkout",
  "claim",
  "classify-ad-sets",
  "columns",
  "confirm",
  "connect",
  "connect-ad",
  "connections",
  "creative-library",
  "deletion-status",
  "disconnect",
  "dodo",
  "editors",
  "feedback",
  "forgot-password",
  "import-csv",
  "invite",
  "invites",
  "join",
  "join-code",
  "leaderboard",
  "leave",
  "link-suggestions",
  "links",
  "login",
  "members",
  "meta",
  "my-avatar",
  "my-performance",
  "onboarding",
  "options",
  "peeps",
  "performance",
  "portal",
  "products",
  "promo",
  "promote",
  "remove-access",
  "reset-password",
  "scoreboard",
  "select-workspace",
  "selection",
  "settings",
  "signout",
  "start",
  "submissions",
  "submit",
  "sync",
  "tag-groups",
  "tag-options",
  "tags",
  "team",
  "test",
  "v1",
  "walkthrough",
  "webhooks",
  "workspaces",
  "zernio",
]);

/**
 * `/api/workspaces/12/editors/7?x=1` and `/api/workspaces/[workspaceId]/editors/[editorId]/route`
 * both become `/api/workspaces/[id]/editors/[id]`.
 */
export function safeRoutePath(path: string): string {
  const pathname = path.split(/[?#]/, 1)[0] ?? "";
  const segments = pathname
    .split("/")
    .filter((segment) => segment !== "" && !/^\(.*\)$/.test(segment));
  const last = segments.at(-1);
  if (last === "page" || last === "route") segments.pop();
  return `/${segments
    .slice(0, 10)
    .map((segment) => (STATIC_ROUTE_SEGMENTS.has(segment) ? segment : "[id]"))
    .join("/")}`;
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return allowed.find((item) => item === value) ?? null;
}

function read(source: unknown, key: string): unknown {
  return typeof source === "object" && source !== null ? Reflect.get(source, key) : undefined;
}

/** Shapes of the credentials this app handles: Meta, JWT, PostHog, Supabase and long random tokens. */
const SECRET_LIKE = /EAA[A-Za-z0-9]{12}|eyJ[A-Za-z0-9_-]{8}|ph[cx]_|sb_|sbp_|[A-Za-z0-9_-]{41}/;

export function safeErrorType(value: unknown): string {
  return typeof value === "string" && /^[A-Z][A-Za-z0-9]{0,39}(?:Error|Exception)$/.test(value) && !SECRET_LIKE.test(value)
    ? value
    : FALLBACK_TYPE;
}

/** React's production errors carry only a number, which is what makes them readable. */
function safeErrorValue(value: unknown): string {
  const match = typeof value === "string" ? /^Minified React error #(\d{1,4});/.exec(value) : null;
  return match ? `Minified React error #${match[1]}` : REDACTED_MESSAGE;
}

function safeFunctionName(value: unknown): string {
  return typeof value === "string" &&
    value.length <= 80 &&
    /^(?:async |new )?[A-Za-z_$<][\w$>]*(?:\.[A-Za-z_$<][\w$>]*){0,4}$/.test(value) &&
    !SECRET_LIKE.test(value)
    ? value
    : "?";
}

const UNKNOWN_FILE = "[unknown]";
const CODE_FILE = /^[\w@.$()[\]~+/-]{1,240}\.(?:js|mjs|cjs|jsx|ts|mts|tsx)$/;

/** Keeps a path inside the build, the source tree or a package. A page URL or a home folder never matches. */
function safeFilename(value: unknown, platform: SafeFrame["platform"]): string {
  if (typeof value !== "string") return UNKNOWN_FILE;
  const path = value.split(/[?#]/, 1)[0] ?? "";
  if (platform === "node:javascript" && /^node:[a-z_/]{1,60}$/.test(path)) return path;
  const roots = platform === "web:javascript" ? ["_next/static/"] : [".next/", "node_modules/", "src/"];
  for (const root of roots) {
    const at = path.startsWith(root) ? 0 : path.lastIndexOf(`/${root}`) + 1;
    if (at === 0 && !path.startsWith(root)) continue;
    const kept = path.slice(at);
    return CODE_FILE.test(kept) && !kept.includes("..") && !/EAA[A-Za-z0-9]{12}|eyJ[A-Za-z0-9_-]{8}/.test(kept) ? kept : UNKNOWN_FILE;
  }
  return UNKNOWN_FILE;
}

function safePosition(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeFrame(frame: unknown, platform: SafeFrame["platform"]): SafeFrame {
  const filename = safeFilename(read(frame, "filename"), platform);
  const lineno = safePosition(read(frame, "lineno"));
  const colno = safePosition(read(frame, "colno"));
  return {
    platform,
    filename,
    function: safeFunctionName(read(frame, "function")),
    ...(lineno === undefined ? {} : { lineno }),
    ...(colno === undefined ? {} : { colno }),
    in_app: filename !== UNKNOWN_FILE && !filename.startsWith("node:") && !filename.includes("node_modules/"),
  };
}

function safeException(entry: unknown, platform: SafeFrame["platform"]): SafeException {
  const mechanism = read(entry, "mechanism");
  const frames = read(read(entry, "stacktrace"), "frames");
  return {
    type: safeErrorType(read(entry, "type")),
    value: safeErrorValue(read(entry, "value")),
    mechanism: {
      handled: read(mechanism, "handled") === true,
      type: "generic",
      synthetic: read(mechanism, "synthetic") === true,
    },
    ...(Array.isArray(frames) && frames.length > 0
      ? // The newest calls are last.
        { stacktrace: { type: "raw", frames: frames.slice(-MAX_FRAMES).map((frame: unknown) => safeFrame(frame, platform)) } }
      : {}),
  };
}

const RELEASE = /^[0-9a-f]{7,40}$/;
const LIBRARY_VERSION = /^\d{1,4}\.\d{1,5}\.\d{1,5}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a caller passes as the additional properties of `captureException`. */
export function monitoringProperties(context: MonitoringContext): Record<string, string> {
  const properties: Record<string, string> = { error_code: context.code };
  if (context.route !== undefined) properties.route = safeRoutePath(context.route);
  if (context.routeType !== undefined) properties.route_type = context.routeType;
  if (context.environment !== undefined) properties.app_env = context.environment;
  if (context.release !== undefined && RELEASE.test(context.release)) properties.app_release = context.release;
  return properties;
}

/** The deployment and SDK version, on every kind of event. */
function safeBuildProperties(properties: unknown): Record<string, string> {
  const safe: Record<string, string> = {};
  const environment = oneOf(MONITORING_ENVIRONMENTS, read(properties, "app_env"));
  if (environment !== null) safe.app_env = environment;
  const release = read(properties, "app_release");
  if (typeof release === "string" && RELEASE.test(release)) safe.app_release = release;

  const library = oneOf(["web", "posthog-node"], read(properties, "$lib"));
  if (library !== null) safe.$lib = library;
  const version = read(properties, "$lib_version");
  if (typeof version === "string" && LIBRARY_VERSION.test(version)) safe.$lib_version = version;
  return safe;
}

function safeProperties({
  properties,
  platform,
  fallbackCode,
}: {
  properties: unknown;
  platform: SafeFrame["platform"];
  fallbackCode: MonitoringErrorCode;
}): SafeProperties | null {
  const list = read(properties, "$exception_list");
  if (!Array.isArray(list) || list.length === 0) return null;

  const code = oneOf(MONITORING_ERROR_CODES, read(properties, "error_code")) ?? fallbackCode;
  const safe: SafeProperties = {
    $exception_list: list.slice(0, MAX_EXCEPTIONS).map((entry: unknown) => safeException(entry, platform)),
    $exception_level: oneOf(["fatal", "error", "warning"], read(properties, "$exception_level")) ?? "error",
    error_code: code,
    $process_person_profile: false,
    $geoip_disable: true,
  };
  Object.assign(safe, safeBuildProperties(properties));
  // Only a fingerprint made of a fixed code; the default grouping is by type and stack.
  if (read(properties, "$exception_fingerprint") === `vayu:${code}`) safe.$exception_fingerprint = `vayu:${code}`;

  // The browser SDK reports the page it was on; only the route's shape is kept.
  const route = read(properties, "route") ?? (platform === "web:javascript" ? read(properties, "$pathname") : undefined);
  if (typeof route === "string") safe.route = safeRoutePath(route);
  const routeType = oneOf(MONITORING_ROUTE_TYPES, read(properties, "route_type"));
  if (routeType !== null) safe.route_type = routeType;
  return safe;
}

/** The properties `trackEvent` may send with an event, and all that `before_send` keeps of them. */
export function productEventProperties(event: ProductEventName, properties: unknown): Record<string, string | boolean> {
  const safe: Record<string, string | boolean> = {};
  const role = oneOf(PRODUCT_EVENT_ROLES, read(properties, "role"));
  if (role !== null) safe.role = role;
  const route = read(properties, "route");
  if (typeof route === "string") safe.route = safeRoutePath(route);
  for (const name of PRODUCT_EVENTS[event]) {
    const value = read(properties, name);
    if (name === "has_filters" || name === "has_search") {
      if (typeof value === "boolean") safe[name] = value;
      continue;
    }
    const word = oneOf<string>(PRODUCT_EVENT_ENUMS[name], value);
    if (word !== null) safe[name] = word;
  }
  return safe;
}

function safeBrowserProperties(event: CaptureResult): Record<string, unknown> | null {
  if (event.event === "$exception") {
    return safeProperties({ properties: event.properties, platform: "web:javascript", fallbackCode: "browser_unhandled" });
  }
  if (!isProductEventName(event.event) || !isProductAnalyticsEnabled(process.env.NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED)) return null;
  return {
    ...productEventProperties(event.event, event.properties),
    ...safeBuildProperties(event.properties),
    $process_person_profile: false,
    $geoip_disable: true,
  };
}

/** `before_send` for posthog-js. */
export function redactBrowserEvent(event: CaptureResult | null): CaptureResult | null {
  try {
    if (event === null) return null;
    const token = read(event.properties, "token");
    const distinctId = read(event.properties, "distinct_id");
    // The SDK's own anonymous id is a UUID; anything else was set by a caller.
    if (typeof token !== "string" || !/^phc_[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    if (typeof distinctId !== "string" || !UUID.test(distinctId) || !UUID.test(event.uuid)) return null;
    const properties = safeBrowserProperties(event);
    if (properties === null) return null;
    return {
      uuid: event.uuid,
      event: event.event,
      properties: { ...properties, token, distinct_id: distinctId },
      ...(event.timestamp instanceof Date ? { timestamp: event.timestamp } : {}),
    };
  } catch {
    return null;
  }
}

/** `beforeSend` for posthog-node. */
export function redactServerEvent(event: EventMessage | null): EventMessage | null {
  try {
    if (event === null || event.event !== "$exception") return null;
    // Set by the SDK: a random UUID, because captureServerException passes none.
    if (event.distinctId === undefined || !UUID.test(event.distinctId)) return null;
    const properties = safeProperties({ properties: event.properties, platform: "node:javascript", fallbackCode: "server_request_error" });
    if (properties === null) return null;
    return {
      distinctId: event.distinctId,
      event: "$exception",
      properties,
      options: { process_person_profile: false },
      disableGeoip: true,
      ...(event.uuid !== undefined && UUID.test(event.uuid) ? { uuid: event.uuid } : {}),
      ...(event.timestamp instanceof Date ? { timestamp: event.timestamp } : {}),
    };
  } catch {
    return null;
  }
}
