/**
 * How a Meta ad account gets its data (`meta_connections.provider`).
 *  - `meta_token`: a pasted access token, kept in Vault.
 *  - `zernio`: "Connect Meta", a Facebook login held by Zernio.
 *  - `csv_only`: neither; CSV import only, and no provider is ever called.
 */
export const META_CONNECTION_PROVIDERS = ["meta_token", "zernio", "csv_only"] as const;
export type MetaConnectionProvider = (typeof META_CONNECTION_PROVIDERS)[number];

/** What the account can do: `api` covers both providers that reach Meta. */
export const META_CONNECTION_MODES = ["api", "csv_only"] as const;
export type MetaConnectionMode = (typeof META_CONNECTION_MODES)[number];

export type MetaConnectionCapabilities = { test: boolean; sync: boolean; csv_import: boolean };

export function connectionMode(provider: MetaConnectionProvider): MetaConnectionMode {
  switch (provider) {
    case "meta_token":
    case "zernio":
      return "api";
    case "csv_only":
      return "csv_only";
    default: {
      const unreachable: never = provider;
      return unreachable;
    }
  }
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

/** Public shape of a connection row: its provider, and what that allows. */
export function presentConnection<T extends { provider: MetaConnectionProvider }>(row: T) {
  const mode = connectionMode(row.provider);
  return { ...row, has_token: row.provider === "meta_token", mode, capabilities: connectionCapabilities(mode) };
}

/** The columns every route returns for a connection. Never the Vault secret id. */
export const CONNECTION_COLUMNS =
  "id, workspace_id, ad_account_id, display_name, currency, timezone_name, status, last_synced_at, last_sync_error, next_sync_allowed_at, last_manual_sync_at, token_expires_at, provider";

export const CSV_ONLY_MESSAGE = "This ad account is CSV-only. Import a CSV, or add an access token to use the Meta API.";
