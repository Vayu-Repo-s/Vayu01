import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authPath,
  browserLocationAdapter,
  cleanAuthHistoryUrl,
  createEmailLinkStore,
  resolveEffectiveNext,
  type BrowserLocationAdapter,
} from "./email-link-store";

const VALID_TOKEN = "a".repeat(32);

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeAdapter(initialHash: string, initialUrl = "/auth/confirm") {
  let hash = initialHash;
  let url = initialUrl;
  let stripCalls = 0;
  const hashListeners = new Set<() => void>();
  const popListeners = new Set<() => void>();
  const adapter: BrowserLocationAdapter = {
    getHash: () => hash,
    getSearch: () => new URL(url, "https://local.invalid").search,
    stripHash: ({ capturedNext, generation }) => {
      stripCalls += 1;
      const parsed = new URL(url, "https://local.invalid");
      url = cleanAuthHistoryUrl({
        pathname: parsed.pathname,
        search: parsed.search,
        capturedNext,
        generation,
      });
      hash = "";
    },
    addHashChangeListener: (listener) => {
      hashListeners.add(listener);
      return () => hashListeners.delete(listener);
    },
    addPopStateListener: (listener) => {
      popListeners.add(listener);
      return () => popListeners.delete(listener);
    },
  };
  return {
    adapter,
    getHash: () => hash,
    getUrl: () => url,
    getStripCalls: () => stripCalls,
    triggerHashChange(nextHash: string) {
      hash = nextHash;
      for (const listener of hashListeners) listener();
    },
    triggerPopState(nextUrl: string, nextHash = "") {
      url = nextUrl;
      hash = nextHash;
      for (const listener of popListeners) listener();
    },
  };
}

describe("email-link-store", () => {
  it("parses fragment, strips it while preserving safe return path, and survives React StrictMode double subscribe", () => {
    const mock = makeAdapter(
      `#token_hash=${VALID_TOKEN}&type=recovery&next=${encodeURIComponent("https://app.vayuagents.com/auth/reset-password?next=/invite")}`,
      "/auth/reset-password",
    );
    const store = createEmailLinkStore("recovery", mock.adapter);
    expect(store.getServerSnapshot()).toEqual({
      ready: false,
      link: null,
      next: null,
      source: "none",
      generation: 0,
    });

    const onChange = vi.fn();
    // StrictMode mount #1
    const unsub1 = store.subscribe(onChange);
    expect(mock.getHash()).toBe("");
    expect(mock.getUrl()).toBe("/auth/reset-password?next=%2Finvite");
    expect(mock.getStripCalls()).toBe(1);
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: { tokenHash: VALID_TOKEN, next: "/invite" },
      next: "/invite",
      source: "valid-hash",
      generation: 1,
    });

    // StrictMode cleanup + mount #2 (hash is already stripped)
    unsub1();
    const unsub2 = store.subscribe(onChange);
    expect(mock.getStripCalls()).toBe(1);
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: { tokenHash: VALID_TOKEN, next: "/invite" },
      next: "/invite",
      source: "valid-hash",
      generation: 1,
    });

    // Clear wipes the token from memory while retaining safe next and monotonic generation
    store.clear(1);
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: null,
      next: "/invite",
      source: "valid-hash",
      generation: 1,
    });
    unsub2();
  });

  it("reads live ?next= from browser location on initial mount even when server pageNext is stale", () => {
    const mock = makeAdapter("", "/auth/confirm?next=%2Fjoin");
    const store = createEmailLinkStore("signup", mock.adapter);
    const unsub = store.subscribe(() => {});
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: null,
      next: "/join",
      source: "none",
      generation: 0,
    });
    expect(resolveEffectiveNext(store.getSnapshot().next, "/")).toBe("/join");
    unsub();
  });

  it("strips malformed or wrong-type fragments and reports invalid-hash", () => {
    const mock = makeAdapter(`#token_hash=${VALID_TOKEN}&type=signup`, "/auth/reset-password?foo=1");
    const store = createEmailLinkStore("recovery", mock.adapter);
    const unsub = store.subscribe(() => {});
    expect(mock.getHash()).toBe("");
    expect(mock.getUrl()).toBe("/auth/reset-password");
    expect(mock.getStripCalls()).toBe(1);
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: null,
      next: "/",
      source: "invalid-hash",
      generation: 1,
    });
    unsub();
  });

  it("syncs with browser history on popstate, drops stale token/next, and resets attempt generation", () => {
    // Link 1: no next -> /auth/confirm
    const mock = makeAdapter(`#token_hash=${VALID_TOKEN}&type=signup`, "/auth/confirm");
    const store = createEmailLinkStore("signup", mock.adapter);
    const unsub = store.subscribe(() => {});
    expect(mock.getUrl()).toBe("/auth/confirm");
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: { tokenHash: VALID_TOKEN, next: "/" },
      next: "/",
      source: "valid-hash",
      generation: 1,
    });

    // Link 2 pasted in same tab with /join -> /auth/confirm?next=%2Fjoin
    const fresh = "b".repeat(32);
    mock.triggerHashChange(
      `#token_hash=${fresh}&type=signup&next=${encodeURIComponent("https://app.vayuagents.com/auth/confirm?next=/join")}`,
    );
    expect(mock.getUrl()).toBe("/auth/confirm?next=%2Fjoin");
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: { tokenHash: fresh, next: "/join" },
      next: "/join",
      source: "valid-hash",
      generation: 2,
    });

    // Stale clear from generation 1 cannot erase generation 2's fresh link
    store.clear(1);
    expect(store.getSnapshot().link?.tokenHash).toBe(fresh);

    // User presses browser Back (popstate) to /auth/confirm (no ?next=): drops stale token & /join, advances generation
    mock.triggerPopState("/auth/confirm");
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: null,
      next: "/",
      source: "none",
      generation: 3,
    });
    expect(resolveEffectiveNext(store.getSnapshot().next, "/join")).toBe("/");

    // User presses browser Forward (popstate) to /auth/confirm?next=%2Fjoin: picks up /join cleanly
    mock.triggerPopState("/auth/confirm?next=%2Fjoin");
    expect(store.getSnapshot()).toEqual({
      ready: true,
      link: null,
      next: "/join",
      source: "none",
      generation: 4,
    });
    expect(resolveEffectiveNext(store.getSnapshot().next, "/")).toBe("/join");
    unsub();
  });

  it("sanitizes URL and passes null state in browserLocationAdapter.stripHash so Next updates router URL", () => {
    const replaceState = vi.fn();
    vi.stubGlobal("window", {
      location: {
        pathname: "/auth/confirm",
        search: "?arbitrary=drop&token=secret",
        hash: `#token_hash=${VALID_TOKEN}&type=signup`,
      },
      history: {
        replaceState,
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const adapter = browserLocationAdapter();
    adapter.stripHash({ capturedNext: "/join", generation: 1 });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/auth/confirm?next=%2Fjoin");
  });

  it("preserves safe invite/join next paths, strips arbitrary/external URLs, and avoids stale fallback", () => {
    expect(authPath("/auth/forgot-password", "/")).toBe("/auth/forgot-password");
    expect(authPath("/auth/forgot-password", "/invite")).toBe("/auth/forgot-password?next=%2Finvite");
    expect(authPath("/auth/forgot-password", "/join")).toBe("/auth/forgot-password?next=%2Fjoin");
    expect(authPath("/auth/forgot-password", "https://evil.example")).toBe("/auth/forgot-password");

    expect(
      cleanAuthHistoryUrl({
        pathname: "/auth/confirm",
        search: "?foo=bar",
        capturedNext: "https://evil.example/steal?x=1",
        generation: 1,
      }),
    ).toBe("/auth/confirm");
    expect(
      cleanAuthHistoryUrl({
        pathname: "/auth/confirm",
        search: "?next=%2Fjoin",
        capturedNext: "/dashboard?tab=1#frag",
        generation: 2,
      }),
    ).toBe("/auth/confirm");

    expect(resolveEffectiveNext("/invite", "/")).toBe("/invite");
    expect(resolveEffectiveNext("/", "/join")).toBe("/");
    expect(resolveEffectiveNext(null, "/join")).toBe("/join");
    expect(resolveEffectiveNext(null, "//evil.example")).toBe("/");
  });
});
