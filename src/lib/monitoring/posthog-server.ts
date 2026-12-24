import "server-only";
import { after } from "next/server";
import type { PostHog, PostHogOptions } from "posthog-node";
import {
  MONITORING_ENVIRONMENTS,
  monitoringProperties,
  parsePostHogConfig,
  redactServerEvent,
  REDACTED_MESSAGE,
  safeErrorType,
  type MonitoringContext,
} from "./posthog-redact";

/**
 * Server error reports to PostHog.
 *
 * Off unless POSTHOG_PROJECT_TOKEN and POSTHOG_HOST are both set and valid:
 * then the SDK is never loaded and nothing is sent or logged. Reporting never
 * throws, so it can't change the outcome of the code that failed.
 */

export type { MonitoringContext };

type Fetch = NonNullable<PostHogOptions["fetch"]>;

const REQUEST_TIMEOUT_MS = 2_000;
const MAX_RETRIES = 1;

let client: { key: string; posthog: Promise<PostHog> } | null = null;

/** Seam for tests; production uses the SDK's own fetch. */
export type CaptureDeps = { fetchImpl?: Fetch };

async function getClient({ fetchImpl }: CaptureDeps): Promise<PostHog | null> {
  const config = parsePostHogConfig({ token: process.env.POSTHOG_PROJECT_TOKEN, host: process.env.POSTHOG_HOST });
  if (config === null) return null;
  const key = `${config.host} ${config.token}`;
  if (client === null || client.key !== key || fetchImpl !== undefined) {
    const posthog = import("posthog-node").then(
      ({ PostHog }) =>
        new PostHog(config.token, {
          host: config.host,
          enableExceptionAutocapture: false,
          disableGeoip: true,
          beforeSend: redactServerEvent,
          requestTimeout: REQUEST_TIMEOUT_MS,
          fetchRetryCount: MAX_RETRIES,
          captureMaxRetries: MAX_RETRIES,
          ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
        }),
    );
    client = { key, posthog };
  }
  return client.posthog;
}

/** Next.js signals and cancelled requests, by `digest` or `code`. They are not failures. */
const CONTROL_FLOW =
  /^(?:NEXT_REDIRECT|NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK|NEXT_PRERENDER_INTERRUPTED|NEXT_STATIC_GEN_BAILOUT|BAILOUT_TO_CLIENT_SIDE_RENDERING|HANGING_PROMISE_REJECTION|DYNAMIC_SERVER_USAGE|CLIENT_HOOK_DYNAMIC)(?:;|$)/;
const CANCELLED = new Set(["AbortError", "ResponseAborted"]);
const SIGNED_OUT = new Set(["AuthSessionMissingError"]);

function field(error: unknown, key: string): unknown {
  return typeof error === "object" && error !== null ? Reflect.get(error, key) : undefined;
}

/** Not worth a report: control flow, a cancelled request, or an auth answer that is the caller's own (4xx). */
export function isExpectedError(error: unknown): boolean {
  for (const key of ["digest", "code"]) {
    const value = field(error, key);
    if (typeof value === "string" && CONTROL_FLOW.test(value)) return true;
  }
  const name = field(error, "name");
  if (typeof name !== "string") return false;
  if (CANCELLED.has(name) || SIGNED_OUT.has(name)) return true;
  const status = field(error, "status");
  return /^Auth\w*Error$/.test(name) && typeof status === "number" && status >= 400 && status < 500;
}

/** The type and the code locations only: no message, cause or extra fields. */
function toSafeError(error: unknown): Error {
  const safe = new Error(REDACTED_MESSAGE);
  if (!(error instanceof Error)) return safe;
  safe.name = safeErrorType(error.name);
  const frames = (error.stack ?? "").split("\n").filter((line) => /^\s+at \S/.test(line));
  safe.stack = [`${safe.name}: ${REDACTED_MESSAGE}`, ...frames].join("\n");
  return safe;
}

/**
 * Errors already reported, so one that is reported where it is caught and then
 * rethrown isn't sent again by `onRequestError`. On globalThis because
 * instrumentation and routes are separate bundles.
 */
const REPORTED = Symbol.for("vayu.monitoring.reported");
function claimReport(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return true;
  const existing: unknown = Reflect.get(globalThis, REPORTED);
  const reported: WeakSet<object> = existing instanceof WeakSet ? existing : new WeakSet();
  if (existing !== reported) Reflect.set(globalThis, REPORTED, reported);
  if (reported.has(error)) return false;
  reported.add(error);
  return true;
}

function deployment(): Pick<MonitoringContext, "environment" | "release"> {
  const environment = MONITORING_ENVIRONMENTS.find((name) => name === (process.env.VERCEL_ENV ?? process.env.NODE_ENV));
  const release = process.env.VERCEL_GIT_COMMIT_SHA;
  return { ...(environment === undefined ? {} : { environment }), ...(release === undefined ? {} : { release }) };
}

/** Sends one report and waits for it (bounded). Use it where the work is already in the background. */
export async function captureServerException(error: unknown, context: MonitoringContext, deps: CaptureDeps = {}): Promise<void> {
  try {
    if (isExpectedError(error)) return;
    const posthog = await getClient(deps);
    if (posthog === null || !claimReport(error)) return;
    await posthog.captureExceptionImmediate(toSafeError(error), {
      properties: monitoringProperties({ ...deployment(), ...context }),
      options: { process_person_profile: false },
    });
  } catch {
    // Reporting is best effort.
  }
}

/** Reports after the response is sent, for Route Handlers and server actions. */
export function reportServerError(error: unknown, context: MonitoringContext): void {
  try {
    after(() => captureServerException(error, context));
  } catch {
    // Outside a request there is no response to wait for.
    void captureServerException(error, context);
  }
}
