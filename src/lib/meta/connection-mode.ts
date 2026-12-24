/**
 * How a Meta ad account gets its data. Derived, never stored: an account
 * without a saved token can't reach Meta, so it is CSV-only.
 *  - `api`: a token is in Vault; Test, Sync now and CSV import all work.
 *  - `csv_only`: no token; CSV import only, and no provider is ever called.
 */
export const META_CONNECTION_MODES = ["api", "csv_only"] as const;
export type MetaConnectionMode = (typeof META_CONNECTION_MODES)[number];

export type MetaConnectionCapabilities = { test: boolean; sync: boolean; csv_import: boolean };

export function connectionMode(accessTokenSecretId: string | null): MetaConnectionMode {
  return accessTokenSecretId === null ? "csv_only" : "api";
}

/** What the UI may offer for an account. Says nothing about the token itself. */
export function connectionCapabilities(mode: MetaConnectionMode): MetaConnectionCapabilities {
  switch (mode) {
    case "api":
      return { test: true, sync: true, csv_import: true };
    case "csv_only":
      return { test: false, sync: false, csv_import: true };
    default: {
      const unreachable: never = mode;
      return unreachable;
    }
  }
}

export const CSV_ONLY_MESSAGE = "This ad account is CSV-only. Import a CSV, or add an access token to use the Meta API.";
