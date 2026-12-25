import type { WorkspaceRole } from "@/lib/api/http";

/**
 * Private in-memory stale-while-revalidate (SWR) cache for workspace data.
 *
 * Security & privacy invariants:
 * - Strictly in-memory (never localStorage, sessionStorage, or CDN).
 * - Every entry is keyed by (userId, workspaceId, role, key) so switching
 *   users, workspaces, or roles can never read another scope's cached data.
 * - Cleared immediately on sign-out, workspace switch, role change, workspace
 *   mismatch, or any 401/403/404 response.
 * - Never caches mutations or 402 billing pause checks.
 */

export type CacheScope = {
  userId: string;
  workspaceId: number;
  role: WorkspaceRole;
};

export type CacheEntry<T> = {
  data: T;
  updatedAt: number;
  workspaceId: number;
};

export type CacheReadResult<T> = {
  data: T;
  updatedAt: number;
  stale: boolean;
};

export const DEFAULT_STALE_TIME_MS = 30_000;
export const DEFAULT_MAX_AGE_MS = 5 * 60_000;

export function isAccessLossStatus(status: number | undefined): boolean {
  return status === 401 || status === 403 || status === 404;
}

export function buildCacheKey(scope: CacheScope, key: string): string {
  return JSON.stringify([scope.userId, scope.workspaceId, scope.role, key]);
}

type InFlightRecord<T> = {
  workspaceId: number;
  generation: number;
  controller: AbortController;
  subscribers: number;
  promise: Promise<T>;
};

export class WorkspaceSwrCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, InFlightRecord<unknown>>();
  private activeScope: CacheScope | null = null;
  private generation = 0;

  constructor(
    private readonly options: {
      staleTimeMs?: number;
      maxAgeMs?: number;
      now?: () => number;
      isBrowser?: () => boolean;
    } = {},
  ) {}

  private get staleTimeMs(): number {
    return this.options.staleTimeMs ?? DEFAULT_STALE_TIME_MS;
  }

  private get maxAgeMs(): number {
    return this.options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private inBrowser(): boolean {
    return this.options.isBrowser ? this.options.isBrowser() : typeof window !== "undefined";
  }

  getActiveScope(): CacheScope | null {
    if (!this.inBrowser()) return null;
    return this.activeScope;
  }

  /**
   * Registers the currently rendered workspace scope. Whenever user, workspace,
   * or role changes, clears all cached entries and bumps generation so no late
   * response from the previous scope can repopulate the cache.
   * No-op on the server (SSR) so module-level state never leaks across requests.
   */
  setActiveScope(scope: CacheScope | null): void {
    if (!this.inBrowser()) return;
    const prev = this.activeScope;
    if (
      prev !== null &&
      scope !== null &&
      prev.userId === scope.userId &&
      prev.workspaceId === scope.workspaceId &&
      prev.role === scope.role
    ) {
      return;
    }
    this.activeScope = scope;
    if (prev !== null || scope === null) {
      this.clearAll();
    }
  }

  /**
   * Resolves a full CacheScope for loaders that know workspaceId (and optionally
   * role). Always binds to the active userId and role when available.
   */
  resolveScope(workspaceId: number, role?: WorkspaceRole): CacheScope {
    const active = this.inBrowser() ? this.activeScope : null;
    const userId = active?.userId ?? "anonymous";
    const resolvedRole =
      role ??
      (active && active.workspaceId === workspaceId ? active.role : "editor");
    return { userId, workspaceId, role: resolvedRole };
  }

  get<T>(scope: CacheScope, key: string): CacheReadResult<T> | null {
    if (!this.inBrowser()) return null;
    const composite = buildCacheKey(scope, key);
    const entry = this.entries.get(composite);
    if (!entry) return null;
    const age = this.now() - entry.updatedAt;
    if (age > this.maxAgeMs) {
      this.entries.delete(composite);
      return null;
    }
    return {
      data: entry.data as T,
      updatedAt: entry.updatedAt,
      stale: age >= this.staleTimeMs,
    };
  }

  /**
   * Seeds the cache with initial data (e.g. from SSR streaming in Wave 2).
   * - No-op on the server (`typeof window === "undefined"`).
   * - When `ifAbsent` is true (or `seededAt` is older than an existing live
   *   entry), never overwrites a newer client cache entry.
   */
  seed<T>(
    scope: CacheScope,
    key: string,
    data: T,
    options: { ifAbsent?: boolean; seededAt?: number } = {},
  ): boolean {
    if (!this.inBrowser()) return false;
    const composite = buildCacheKey(scope, key);
    const currentNow = this.now();
    const existing = this.entries.get(composite);
    if (existing && currentNow - existing.updatedAt <= this.maxAgeMs) {
      if (options.ifAbsent) return false;
      if (options.seededAt !== undefined && existing.updatedAt >= options.seededAt) {
        return false;
      }
    }
    this.entries.set(composite, {
      data,
      updatedAt: options.seededAt ?? currentNow,
      workspaceId: scope.workspaceId,
    });
    return true;
  }

  seedIfAbsent<T>(scope: CacheScope, key: string, data: T, seededAt?: number): boolean {
    return this.seed(scope, key, data, { ifAbsent: true, seededAt });
  }

  /**
   * Fetches and caches a value with in-flight request deduplication.
   * Aborting a single caller does not cancel the shared request unless all
   * callers awaiting it have aborted.
   */
  async fetch<T>({
    scope,
    key,
    fetcher,
    signal,
    force = false,
  }: {
    scope: CacheScope;
    key: string;
    fetcher: (signal: AbortSignal) => Promise<T>;
    signal?: AbortSignal;
    force?: boolean;
  }): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (!this.inBrowser()) {
      const controller = new AbortController();
      return fetcher(signal ?? controller.signal);
    }

    const composite = buildCacheKey(scope, key);
    const startGen = this.generation;
    let record = !force ? (this.inFlight.get(composite) as InFlightRecord<T> | undefined) : undefined;

    if (!record) {
      const controller = new AbortController();
      const promise = (async () => {
        try {
          const data = await fetcher(controller.signal);
          if (!controller.signal.aborted && this.generation === startGen) {
            this.entries.set(composite, {
              data,
              updatedAt: this.now(),
              workspaceId: scope.workspaceId,
            });
          }
          return data;
        } finally {
          if (this.inFlight.get(composite)?.controller === controller) {
            this.inFlight.delete(composite);
          }
        }
      })();
      record = { workspaceId: scope.workspaceId, generation: startGen, controller, subscribers: 0, promise };
      this.inFlight.set(composite, record as InFlightRecord<unknown>);
    }

    const activeRecord = record;
    activeRecord.subscribers += 1;

    if (!signal) {
      try {
        return await activeRecord.promise;
      } finally {
        activeRecord.subscribers = Math.max(0, activeRecord.subscribers - 1);
      }
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        activeRecord.subscribers = Math.max(0, activeRecord.subscribers - 1);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (activeRecord.subscribers === 0) {
          activeRecord.controller.abort();
        }
        reject(new DOMException("Aborted", "AbortError"));
      };

      signal.addEventListener("abort", onAbort, { once: true });
      activeRecord.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  }

  invalidateKey(scope: CacheScope, key: string): void {
    const composite = buildCacheKey(scope, key);
    this.entries.delete(composite);
    this.inFlight.delete(composite);
    this.generation += 1;
  }

  invalidateWorkspace(workspaceId: number): void {
    for (const [composite, entry] of this.entries) {
      if (entry.workspaceId === workspaceId) {
        this.entries.delete(composite);
      }
    }
    for (const [composite, pending] of this.inFlight) {
      if (pending.workspaceId === workspaceId) {
        this.inFlight.delete(composite);
      }
    }
    this.generation += 1;
  }

  clearAll(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.generation += 1;
  }

  /** Visible entry count (primarily for diagnostics/tests). */
  get size(): number {
    return this.entries.size;
  }
}

export const workspaceCache = new WorkspaceSwrCache();

/** Extract workspace ID from `/api/workspaces/:id/...` URLs when present. */
export function workspaceIdFromApiUrl(url: string): number | null {
  const match = /\/api\/workspaces\/(\d+)(?:\/|$|\?)/.exec(url);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
