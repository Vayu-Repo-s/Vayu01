import { vi } from "vitest";

export type ZernioCall = { method: string; path: string; query: Record<string, string>; body: unknown; headers: Headers };
export type ZernioAnswer = { status?: number; body?: unknown; headers?: Record<string, string> };

/**
 * A stand-in for `fetch` that speaks to `https://zernio.com/api/v1` (paths as
 * they are) and `https://api.zernio.com/v2` (paths kept with their `/v2`) only,
 * and records every call. Anything the test doesn't answer is a 404.
 */
export function createFakeZernio(respond: (call: ZernioCall) => ZernioAnswer | undefined) {
  const calls: ZernioCall[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const v1 = url.origin === "https://zernio.com" && url.pathname.startsWith("/api/v1/");
    const v2 = url.origin === "https://api.zernio.com" && url.pathname.startsWith("/v2/");
    if (!v1 && !v2) throw new Error(`unexpected host ${url.origin}`);
    // The key must never follow a redirect.
    if (init?.redirect !== "error") throw new Error("redirects must be refused");
    const call: ZernioCall = {
      method: init?.method ?? "GET",
      path: v1 ? url.pathname.slice("/api/v1".length) : url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    const answer = respond(call) ?? { status: 404, body: { error: "not found" } };
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status ?? 200,
      headers: answer.headers,
    });
  });
  return { calls, fetchImpl };
}
