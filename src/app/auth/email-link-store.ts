import { parseEmailLink, type EmailLink, type EmailLinkType } from "@/lib/auth/email-link";
import { safeNextPath } from "@/lib/destinations";

export type EmailLinkSource = "none" | "valid-hash" | "invalid-hash";

export type EmailLinkSnapshot = {
  ready: boolean;
  link: EmailLink | null;
  /** Authoritative safe `next` for the current history entry; persists through clear(), replaced on hashchange/popstate. */
  next: string | null;
  source: EmailLinkSource;
  /** Monotonic counter incremented on each captured hash or history traversal; persists through clear(). */
  generation: number;
};

export type BrowserLocationAdapter = {
  getHash: () => string;
  getSearch: () => string;
  stripHash: (options: { capturedNext: string | null; generation: number }) => void;
  addHashChangeListener: (listener: () => void) => () => void;
  addPopStateListener: (listener: () => void) => () => void;
};

const SERVER_SNAPSHOT: EmailLinkSnapshot = {
  ready: false,
  link: null,
  next: null,
  source: "none",
  generation: 0,
};
const PRESERVED_RETURN_PATHS = new Set(["/invite", "/join"]);

export function preservedReturnPath(raw: unknown): string | null {
  const safe = safeNextPath(raw);
  return PRESERVED_RETURN_PATHS.has(safe) ? safe : null;
}

function searchNextPath(search: string): string {
  return safeNextPath(new URLSearchParams(search).get("next"));
}

export function cleanAuthHistoryUrl({
  pathname,
  search,
  capturedNext,
  generation,
}: {
  pathname: string;
  search: string;
  capturedNext: string | null;
  generation: number;
}): string {
  const fromFragment = preservedReturnPath(capturedNext);
  const fromSearch =
    generation <= 1
      ? preservedReturnPath(new URLSearchParams(search).get("next"))
      : null;
  const preserved = fromFragment ?? fromSearch;
  return preserved ? `${pathname}?next=${encodeURIComponent(preserved)}` : pathname;
}

export function authPath(
  path: "/auth/forgot-password" | "/auth/confirm" | "/auth/reset-password",
  next: string,
): string {
  const safe = safeNextPath(next);
  return safe === "/" ? path : `${path}?next=${encodeURIComponent(safe)}`;
}

export function resolveEffectiveNext(capturedNext: string | null, pageNext: string): string {
  if (capturedNext !== null) return safeNextPath(capturedNext);
  return safeNextPath(pageNext);
}

export function browserLocationAdapter(): BrowserLocationAdapter {
  return {
    getHash: () => (typeof window === "undefined" ? "" : window.location.hash),
    getSearch: () => (typeof window === "undefined" ? "" : window.location.search),
    stripHash: ({ capturedNext, generation }) => {
      if (typeof window === "undefined") return;
      if (window.location.hash) {
        const cleanUrl = cleanAuthHistoryUrl({
          pathname: window.location.pathname,
          search: window.location.search,
          capturedNext,
          generation,
        });
        window.history.replaceState(null, "", cleanUrl);
      }
    },
    addHashChangeListener: (listener) => {
      if (typeof window === "undefined") return () => {};
      window.addEventListener("hashchange", listener);
      return () => window.removeEventListener("hashchange", listener);
    },
    addPopStateListener: (listener) => {
      if (typeof window === "undefined") return () => {};
      window.addEventListener("popstate", listener);
      return () => window.removeEventListener("popstate", listener);
    },
  };
}

/**
 * Memory-only store for one-time email tokens in the URL fragment.
 * Survives React StrictMode double subscribe/unsubscribe without losing a
 * stripped fragment, syncs with the current browser history entry on popstate,
 * never writes to storage, and can be wiped after use.
 */
export function createEmailLinkStore(
  type: EmailLinkType,
  adapter: BrowserLocationAdapter = browserLocationAdapter(),
) {
  let generation = 0;
  let snapshot: EmailLinkSnapshot = SERVER_SNAPSHOT;
  const listeners = new Set<() => void>();

  function emit() {
    for (const listener of listeners) listener();
  }

  function captureFromLocation() {
    const hash = adapter.getHash();
    const search = adapter.getSearch();
    if (hash) {
      const parsed = parseEmailLink({ hash, type });
      const rawNext = parsed ? parsed.next : null;
      generation += 1;
      const fromSearch =
        generation <= 1 ? preservedReturnPath(new URLSearchParams(search).get("next")) : null;
      const effectiveNext =
        rawNext && rawNext !== "/" ? safeNextPath(rawNext) : (fromSearch ?? "/");
      adapter.stripHash({ capturedNext: rawNext, generation });
      snapshot = {
        ready: true,
        link: parsed,
        next: effectiveNext,
        source: parsed ? "valid-hash" : "invalid-hash",
        generation,
      };
      emit();
      return;
    }
    if (!snapshot.ready) {
      snapshot = {
        ready: true,
        link: null,
        next: searchNextPath(search),
        source: "none",
        generation,
      };
      emit();
    }
  }

  function handlePopState() {
    if (adapter.getHash()) {
      captureFromLocation();
      return;
    }
    const next = searchNextPath(adapter.getSearch());
    generation += 1;
    snapshot = {
      ready: true,
      link: null,
      next,
      source: "none",
      generation,
    };
    emit();
  }

  return {
    getServerSnapshot: (): EmailLinkSnapshot => SERVER_SNAPSHOT,
    getSnapshot: (): EmailLinkSnapshot => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      const removeHashListener = adapter.addHashChangeListener(captureFromLocation);
      const removePopStateListener = adapter.addPopStateListener(handlePopState);
      captureFromLocation();
      return () => {
        listeners.delete(listener);
        removeHashListener();
        removePopStateListener();
      };
    },
    clear(expectedGeneration?: number) {
      if (expectedGeneration !== undefined && expectedGeneration !== generation) return;
      if (snapshot.link === null && snapshot.ready) return;
      snapshot = { ...snapshot, ready: true, link: null };
      emit();
    },
  };
}
