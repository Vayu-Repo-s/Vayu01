import { describe, expect, it, vi } from "vitest";
import { beginRequest, scheduleCancellable, startCancellable } from "./request-lifecycle";

describe("request-lifecycle", () => {
  it("skips starting a request when disposed before the microtask (Strict Mode replay)", async () => {
    const start = vi.fn(async () => "ok");
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const stop = scheduleCancellable(start, { onSuccess, onError });
    stop();
    await Promise.resolve();
    await Promise.resolve();

    expect(start).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("aborts an in-flight request on stop and ignores late settlement", async () => {
    let seenSignal: AbortSignal | undefined;
    let resolveRequest!: (value: string) => void;
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const stop = scheduleCancellable(
      (signal) => {
        seenSignal = signal;
        return new Promise<string>((resolve) => {
          resolveRequest = resolve;
        });
      },
      { onSuccess, onError },
    );

    await Promise.resolve();
    expect(seenSignal).toBeDefined();
    expect(seenSignal?.aborted).toBe(false);

    stop();
    expect(seenSignal?.aborted).toBe(true);

    resolveRequest("late");
    await Promise.resolve();
    await Promise.resolve();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not abort a completed request signal on cleanup", async () => {
    let seenSignal: AbortSignal | undefined;
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const stop = scheduleCancellable(
      async (signal) => {
        seenSignal = signal;
        return "done";
      },
      { onSuccess, onError },
    );

    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledWith("done"));
    stop();
    expect(seenSignal?.aborted).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it("routes synchronous start errors to onError unless disposed", () => {
    const onError = vi.fn();
    const boom = new Error("sync boom");
    const stop = startCancellable(
      () => {
        throw boom;
      },
      { onSuccess: vi.fn(), onError },
    );
    expect(onError).toHaveBeenCalledWith(boom);
    expect(() => stop()).not.toThrow();
  });

  it("beginRequest aborts only while unfinished", () => {
    const inFlight = beginRequest();
    expect(inFlight.signal.aborted).toBe(false);
    inFlight.abort();
    expect(inFlight.signal.aborted).toBe(true);
    expect(() => inFlight.abort()).not.toThrow();

    const settled = beginRequest();
    settled.finish();
    settled.abort();
    expect(settled.signal.aborted).toBe(false);
  });
});
