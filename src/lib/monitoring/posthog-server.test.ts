import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onRequestError } from "@/instrumentation";
import { captureServerException, isExpectedError, reportServerError, type CaptureDeps } from "./posthog-server";

const TOKEN = `phc_${"b".repeat(43)}`;
const HOST = "https://eu.i.posthog.com";
const SECRET = `EAA${"C".repeat(60)}`;

const sdk = vi.hoisted(() => ({ loaded: 0 }));
vi.mock("posthog-node", async (original) => {
  sdk.loaded += 1;
  return await original();
});

const globalFetch = vi.fn(async () => new Response('{"results":{}}', { status: 200 }));

async function textOf(body: BodyInit | null | undefined): Promise<string> {
  const bytes = new Uint8Array(await new Response(body).arrayBuffer());
  return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : Buffer.from(bytes)).toString("utf8");
}

function recorder(respond: () => Promise<Response> = async () => new Response('{"results":{}}', { status: 200 })) {
  const sent: { url: string; body: string }[] = [];
  const fetchImpl: NonNullable<CaptureDeps["fetchImpl"]> = async (url, options) => {
    sent.push({ url, body: await textOf(options.body) });
    return respond();
  };
  return { sent, fetchImpl };
}

beforeEach(() => {
  vi.stubEnv("POSTHOG_PROJECT_TOKEN", TOKEN);
  vi.stubEnv("POSTHOG_HOST", HOST);
  vi.stubGlobal("fetch", globalFetch);
  globalFetch.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// First in the file: the SDK must not have been loaded by anything before it.
describe("when it isn't configured", () => {
  it.each([
    ["nothing is set", "", ""],
    ["the host is missing", TOKEN, ""],
    ["the token is missing", "", HOST],
    ["the host isn't PostHog's", TOKEN, "https://evil.example"],
    ["the token is a personal key", `phx_${"b".repeat(43)}`, HOST],
  ])("does nothing when %s: no SDK, no request, no log", async (_label, token, host) => {
    vi.stubEnv("POSTHOG_PROJECT_TOKEN", token);
    vi.stubEnv("POSTHOG_HOST", host);
    const logs = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
    const { sent, fetchImpl } = recorder();
    await captureServerException(new Error(SECRET), { code: "sync_failed" }, { fetchImpl });
    await captureServerException(new Error(SECRET), { code: "sync_failed" });
    expect(sdk.loaded).toBe(0);
    expect(sent).toEqual([]);
    expect(globalFetch).not.toHaveBeenCalled();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

describe("captureServerException", () => {
  it("sends one safe event through the real SDK", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "0123456789abcdef0123456789abcdef01234567");
    class StoreError extends Error {
      override name = "StoreError";
      spend = "987654.32";
    }
    const error = new StoreError(`spend 987654.32 ${SECRET}`, { cause: new Error(`person@client.example ${SECRET}`) });
    const { sent, fetchImpl } = recorder();
    await captureServerException(error, { code: "sync_failed", route: "/api/workspaces/12/editors/7?token=abc", routeType: "route" }, { fetchImpl });

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request?.url.startsWith(`${HOST}/`)).toBe(true);
    for (const secret of [SECRET, "987654.32", "person@client.example", "token=abc", "spend", process.cwd(), "context_line", "pre_context"]) {
      expect(request?.body, secret).not.toContain(secret);
    }
    const payload: { batch: { event: string; options: unknown; properties: Record<string, unknown> }[] } = JSON.parse(request?.body ?? "");
    expect(payload.batch).toHaveLength(1);
    const [event] = payload.batch;
    expect(event?.event).toBe("$exception");
    expect(event?.options).toEqual({ process_person_profile: false });
    expect(Object.keys(event ?? {}).sort()).toEqual(["distinct_id", "event", "options", "properties", "timestamp", "uuid"]);
    expect(event?.properties).toMatchObject({
      error_code: "sync_failed",
      route: "/api/workspaces/[id]/editors/[id]",
      route_type: "route",
      app_env: "production",
      app_release: "0123456789abcdef0123456789abcdef01234567",
      $geoip_disable: true,
      $exception_list: [{ type: "StoreError", value: "[message removed]" }],
    });
    // Whatever the SDK adds after our hook is listed here, so an upgrade that adds more fails.
    const allowed = new Set([
      "$exception_list", "$exception_level", "error_code", "route", "route_type", "app_env", "app_release",
      "$geoip_disable", "$lib", "$lib_version", "$is_server",
    ]);
    expect(Object.keys(event?.properties ?? {}).filter((key) => !allowed.has(key))).toEqual([]);
  });

  it("reports the same error once, even when it is caught and rethrown", async () => {
    const { sent, fetchImpl } = recorder();
    const error = new Error("x");
    await captureServerException(error, { code: "csv_import_failed" }, { fetchImpl });
    await captureServerException(error, { code: "server_request_error" }, { fetchImpl });
    expect(sent).toHaveLength(1);
  });

  it("swallows a failing or refusing PostHog", async () => {
    const down = recorder(async () => Promise.reject(new Error("network down")));
    await expect(captureServerException(new Error("a"), { code: "sync_failed" }, down)).resolves.toBeUndefined();
    const refusing = recorder(async () => new Response("no", { status: 401 }));
    await expect(captureServerException(new Error("b"), { code: "sync_failed" }, refusing)).resolves.toBeUndefined();
    expect(refusing.sent).toHaveLength(1);
  }, 20_000);

  it("works on thrown values that aren't errors", async () => {
    const { sent, fetchImpl } = recorder();
    await captureServerException(SECRET, { code: "sync_failed" }, { fetchImpl });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).not.toContain(SECRET);
  });

  it("doesn't throw outside a request", () => {
    vi.stubEnv("POSTHOG_HOST", "");
    expect(() => reportServerError(new Error("x"), { code: "sync_failed" })).not.toThrow();
  });
});

describe("isExpectedError", () => {
  const withFields = (fields: Record<string, unknown>) => Object.assign(new Error("x"), fields);

  it.each([
    ["redirect()", { digest: "NEXT_REDIRECT;replace;/login;307;" }],
    ["notFound()", { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }],
    ["a prerender signal", { digest: "HANGING_PROMISE_REJECTION" }],
    ["a cancelled request", { name: "AbortError" }],
    ["no session", { name: "AuthSessionMissingError", status: 400 }],
    ["a wrong password", { name: "AuthApiError", status: 400 }],
  ])("ignores %s", async (_label, fields) => {
    expect(isExpectedError(withFields(fields))).toBe(true);
    const { sent, fetchImpl } = recorder();
    await captureServerException(withFields(fields), { code: "server_request_error" }, { fetchImpl });
    expect(sent).toEqual([]);
  });

  it.each([
    ["a plain error", {}],
    ["an Auth outage", { name: "AuthApiError", status: 503 }],
    ["an ordinary digest", { digest: "1234567890" }],
  ])("reports %s", (_label, fields) => {
    expect(isExpectedError(withFields(fields))).toBe(false);
  });
});

describe("onRequestError", () => {
  const context = {
    routerKind: "App Router",
    routePath: "/api/workspaces/[workspaceId]/editors/route",
    routeType: "route",
    renderSource: "react-server-components",
    revalidateReason: undefined,
  } as const;
  /** Fails the test when anything on the request is read. */
  const untouchable = new Proxy(
    { path: "", method: "", headers: {} },
    { get: () => { throw new Error("the request was read"); } },
  );

  it("reports the route's shape and never reads the request", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
      bodies.push(await textOf(options.body));
      return new Response('{"results":{}}', { status: 200 });
    });
    // A different token, so this test gets a client built with this fetch.
    vi.stubEnv("POSTHOG_PROJECT_TOKEN", `phc_${"d".repeat(43)}`);
    await onRequestError(new Error(SECRET), untouchable, context);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('"route":"/api/workspaces/[id]/editors"');
    expect(bodies[0]).toContain('"error_code":"server_request_error"');
    expect(bodies[0]).not.toContain(SECRET);
  });

  it("does nothing on the Edge runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    await onRequestError(new Error("x"), untouchable, context);
    expect(globalFetch).not.toHaveBeenCalled();
  });
});
