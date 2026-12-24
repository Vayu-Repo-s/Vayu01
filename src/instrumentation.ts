import type { Instrumentation } from "next";

/**
 * Reports errors Next.js caught while rendering, routing or running an action.
 * The request (second argument) is never read: it holds cookies, headers and
 * the full URL. Only the route's pattern and type are passed on.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, ...[, context]) => {
  // Inlined at build time, so the Edge bundle never includes the server SDK.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { captureServerException } = await import("@/lib/monitoring/posthog-server");
    await captureServerException(error, {
      code: "server_request_error",
      route: context.routePath,
      routeType: context.routeType,
    });
  }
};
