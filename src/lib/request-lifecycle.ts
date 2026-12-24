/**
 * Pure per-request cancellation helpers with zero global listeners.
 *
 * - `scheduleCancellable` defers launching a request by one microtask so React
 *   Strict Mode's synchronous setup -> cleanup -> setup replay disposes the
 *   first mount before any network request or AbortController.abort() occurs.
 * - Both helpers track settlement and only call `controller.abort()` when a
 *   request has actually started and has not yet settled.
 * - Late completions/errors never invoke callbacks once disposed.
 */

export type RequestHandlers<T> = {
  onSuccess: (value: T) => void;
  onError: (error: unknown) => void;
};

export type ActiveRequest = {
  readonly signal: AbortSignal;
  readonly finish: () => void;
  readonly abort: () => void;
};

/** Tracks a single imperative request so unmount cleanup only aborts in-flight work. */
export function beginRequest(): ActiveRequest {
  const controller = new AbortController();
  let settled = false;
  return {
    signal: controller.signal,
    finish() {
      settled = true;
    },
    abort() {
      if (!settled && !controller.signal.aborted) {
        controller.abort();
      }
    },
  };
}

/** Starts a cancellable request immediately; cleanup only aborts if still in flight. */
export function startCancellable<T>(
  start: (signal: AbortSignal) => Promise<T>,
  handlers: RequestHandlers<T>,
): () => void {
  let disposed = false;
  let settled = false;
  const controller = new AbortController();

  try {
    start(controller.signal)
      .then((value) => {
        settled = true;
        if (!disposed) handlers.onSuccess(value);
      })
      .catch((error: unknown) => {
        settled = true;
        if (!disposed) handlers.onError(error);
      });
  } catch (error) {
    settled = true;
    if (!disposed) handlers.onError(error);
  }

  return () => {
    disposed = true;
    if (!settled && !controller.signal.aborted) {
      controller.abort();
    }
  };
}

/** Defers starting a cancellable request by one microtask to skip Strict Mode replay. */
export function scheduleCancellable<T>(
  start: (signal: AbortSignal) => Promise<T>,
  handlers: RequestHandlers<T>,
): () => void {
  let disposed = false;
  let cancelStarted: (() => void) | null = null;

  queueMicrotask(() => {
    if (disposed) return;
    cancelStarted = startCancellable(start, {
      onSuccess(value) {
        if (!disposed) handlers.onSuccess(value);
      },
      onError(error) {
        if (!disposed) handlers.onError(error);
      },
    });
  });

  return () => {
    disposed = true;
    cancelStarted?.();
  };
}
