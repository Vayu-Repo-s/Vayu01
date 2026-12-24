import "server-only";

/**
 * Concise `[meta-sync]` progress lines in the server console.
 *
 * Fields are flat primitives only (ids, counts, statuses, times), so no
 * object holding a token or header can be dumped by mistake. Strings are
 * redacted as a second guard: an `access_token=` query value, an
 * `appsecret_proof` value, a Bearer header or anything shaped like a Meta
 * user token (`EAA…`) is replaced before it reaches the console.
 */
export type SyncLogValue = string | number | boolean | null;
export type SyncLogFields = Record<string, SyncLogValue>;

const REDACTIONS: [RegExp, string][] = [
  [/(access_token|appsecret_proof)=[^&\s"']+/gi, "$1=[redacted]"],
  [/Bearer\s+[^\s"']+/gi, "Bearer [redacted]"],
  [/\bEAA[A-Za-z0-9_-]{16,}/g, "[redacted]"],
];

export function redactLogText(text: string): string {
  return REDACTIONS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text);
}

function clean(fields: SyncLogFields): SyncLogFields {
  const out: SyncLogFields = {};
  for (const [key, value] of Object.entries(fields)) out[key] = typeof value === "string" ? redactLogText(value) : value;
  return out;
}

export function logSync(event: string, fields: SyncLogFields): void {
  console.info(`[meta-sync] ${event}`, clean(fields));
}

export function warnSync(event: string, fields: SyncLogFields): void {
  console.warn(`[meta-sync] ${event}`, clean(fields));
}
