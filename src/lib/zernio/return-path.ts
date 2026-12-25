/** Where "Connect Meta" ends: the Integrations tab, with one fixed word about how it went. Client-safe. */
export const ZERNIO_CONNECT_ERRORS = [
  "cancelled",
  "no_facebook_pages",
  "no_ad_accounts",
  "reconnect_mismatch",
  "state_invalid",
  "forbidden",
  "billing_required",
  "reconnect_required",
  "unavailable",
  "connect_failed",
] as const;
export type ZernioConnectError = (typeof ZERNIO_CONNECT_ERRORS)[number];

export const INTEGRATIONS_PATH = "/settings?tab=integrations";

/** Signed in at Facebook: now pick an ad account of this workspace. */
export function zernioPickPath(workspaceId: number): string {
  return `${INTEGRATIONS_PATH}&zernio=pick&workspace=${workspaceId}`;
}

export function zernioErrorPath(error: ZernioConnectError): string {
  return `${INTEGRATIONS_PATH}&zernio_error=${error}`;
}
