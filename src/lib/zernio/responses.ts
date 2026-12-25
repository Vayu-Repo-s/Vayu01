import "server-only";
import type { NextResponse } from "next/server";
import { apiError } from "@/lib/api/http";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { ZernioError } from "./client";

/** A failed "Connect Meta" step as an API answer. Zernio errors carry fixed, safe text. */
export function zernioErrorResponse({ error, route }: { error: unknown; route: string }): NextResponse {
  if (!(error instanceof ZernioError)) {
    reportServerError(error, { code: "zernio_connect_failed", route, routeType: "route" });
    return apiError("server_error", "Could not finish connecting to Meta. Try again.");
  }
  switch (error.reason) {
    case "reconnect":
    case "forbidden":
    case "not_found":
      return apiError("conflict", error.message, { reason: "zernio_reconnect_required" });
    case "throttled":
      return apiError(
        "throttled",
        "Meta asked us to slow down. Try again in a minute.",
        { reason: "zernio_throttled" },
        { "Retry-After": String(Math.ceil(error.retryAfterSeconds ?? 60)) },
      );
    case "account_problem":
      return apiError("unavailable", error.message, { reason: "zernio_unavailable" });
    case "conflict":
    case "too_large":
    case "other":
      return apiError("upstream_error", error.message, { reason: "zernio_failed" });
    default: {
      const unreachable: never = error.reason;
      return unreachable;
    }
  }
}
