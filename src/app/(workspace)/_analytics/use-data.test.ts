import { afterEach, expect, it, vi } from "vitest";
import { workspaceCache } from "../_cache/swr-cache";
import { watchReport } from "./use-data";

vi.mock("../shell", () => ({ metricsUpdatedEvent: "vayu:metrics-updated" }));
afterEach(() => {
  vi.unstubAllGlobals();
  workspaceCache.clearAll();
});

it("skips Strict Mode immediate disposal without fetching", async () => {
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const base = "/api/workspaces/4";
  const url = base + "/scoreboard?from=2026-01-01&to=2026-01-31";
  const publish = vi.fn();
  const stop = watchReport(4, url, publish);
  stop();
  await Promise.resolve();
  await Promise.resolve();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it("refreshes only the latest scoreboard without requesting matrix settings", async () => {
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  const requests: { url: string; signal: AbortSignal; reply: (body: unknown) => void }[] = [];
  vi.stubGlobal(
    "fetch",
    (url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((resolve) => {
        requests.push({ url, signal, reply: (body) => resolve(Response.json(body)) });
      }),
  );
  const base = "/api/workspaces/4";
  const url = base + "/scoreboard?from=2026-01-01&to=2026-01-31";
  const emit = (workspaceId: number) =>
    events.dispatchEvent(new CustomEvent("vayu:metrics-updated", { detail: { workspaceId } }));
  const publish = vi.fn();
  const stop = watchReport(4, url, publish);
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    emit(5);
    expect(requests.map((r) => r.url)).toEqual([url]);
    requests[0].reply({ scoreboard: { workspace_id: 4 } });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    emit(4);
    emit(4);
    expect(requests.map((r) => r.url)).toEqual([url, url, url]);
    expect(requests[1].signal.aborted).toBe(true);
    expect(requests[0].signal.aborted).toBe(false);
    requests[1].reply({ scoreboard: {} });
    requests[2].reply({ scoreboard: { workspace_id: 4, editors: [] } });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    expect(publish).toHaveBeenLastCalledWith({
      key: url,
      data: { scoreboard: { workspace_id: 4, editors: [] } },
    });
  } finally {
    stop();
  }
  expect(requests[2].signal.aborted).toBe(false);
  emit(4);
  expect(requests).toHaveLength(3);
});

it.each(["fetch", "body"])("handles the financial request rejecting during %s on unmount", async (stage) => {
  vi.stubGlobal("window", new EventTarget());
  const rejected = vi.fn();
  const unhandled = vi.fn();
  const pending = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => {
        rejected(signal.reason.name);
        reject(signal.reason);
      }, { once: true });
    });
  const read = vi.fn(pending);
  vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) =>
    stage === "fetch" ? read(signal!) : Promise.resolve({ ok: true, json: () => read(signal!) }),
  );
  const publish = vi.fn();
  const base = "/api/workspaces/4";
  process.on("unhandledRejection", unhandled);
  const stop = watchReport(4, base + "/scoreboard?from=2026-01-01&to=2026-01-31", publish);
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rejected.mock.calls).toEqual([["AbortError"]]);
    expect(unhandled).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  } finally {
    stop();
    process.off("unhandledRejection", unhandled);
  }
});

it("still reports a network failure while the report is mounted", async () => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
  const publish = vi.fn();
  const base = "/api/workspaces/4";
  const url = base + "/scoreboard?from=2026-01-01&to=2026-01-31";
  const stop = watchReport(4, url, publish);
  try {
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith({ key: url, error: expect.any(String) }));
  } finally {
    stop();
  }
});
