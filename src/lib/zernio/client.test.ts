import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MetaApiError } from "@/lib/meta/graph";
import { createFakeZernio, type ZernioAnswer, type ZernioCall } from "@/test/fake-zernio";
import { classifyZernioError, createZernioClient, ZERNIO_MESSAGES, ZernioError } from "./client";

const KEY = "sk_test_secret";
const PROFILE = "profileA";
const SECRET_TEXT = "Meta said: customer Acme token EAAB123";

const warn = vi.fn();
beforeEach(() => {
  warn.mockReset();
  vi.spyOn(console, "warn").mockImplementation(warn);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

function setup(respond: (call: ZernioCall) => ZernioAnswer | undefined) {
  const fake = createFakeZernio(respond);
  const sleeps: number[] = [];
  const onUsage = vi.fn();
  const client = createZernioClient({
    apiKey: KEY,
    fetchImpl: fake.fetchImpl,
    sleep: async (ms) => void sleeps.push(ms),
    onUsage,
  });
  return { ...fake, client, sleeps, onUsage };
}
const failure = async (promise: Promise<unknown>): Promise<ZernioError> => {
  const error: unknown = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ZernioError)) throw new Error("expected a ZernioError");
  return error;
};
async function pagesOf(pages: AsyncGenerator<unknown[], void, undefined>): Promise<unknown[][]> {
  const all: unknown[][] = [];
  for await (const page of pages) all.push(page);
  return all;
}

describe("classifyZernioError", () => {
  it.each([
    [{ status: 403, code: "ads_connection_required" }, "reconnect"],
    [{ status: 401, code: "ACCOUNT_DISCONNECTED" }, "reconnect"],
    [{ status: 400, code: "query_too_large" }, "too_large"],
    [{ status: 403, code: "ads_addon_required" }, "account_problem"],
    [{ status: 401, code: null }, "account_problem"],
    [{ status: 402, code: "free_tier_exceeded" }, "account_problem"],
    [{ status: 403, code: null }, "forbidden"],
    [{ status: 404, code: null }, "not_found"],
    [{ status: 409, code: null }, "conflict"],
    [{ status: 429, code: null }, "throttled"],
    [{ status: 500, code: "whatever" }, "other"],
  ] as const)("%o is %s", (input, reason) => {
    expect(classifyZernioError(input)).toBe(reason);
  });
});

describe("requests and errors", () => {
  it("sends the key as a bearer header only, never in the URL, and refuses redirects", async () => {
    const { client, calls, fetchImpl } = setup(() => ({ body: { accounts: [] } }));
    await client.listAdAccounts("acc1");
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(String(fetchImpl.mock.calls[0]?.[0])).not.toContain(KEY);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", cache: "no-store" });
  });

  it("carries fixed text: the provider's message, the key and the ids reach neither the error nor the log", async () => {
    const { client } = setup(() => ({ status: 403, body: { error: SECRET_TEXT, code: `x ${SECRET_TEXT}` } }));
    const error = await failure(client.adMedia({ accountId: "acc1", metaAdId: "998877" }));
    expect(error).toBeInstanceOf(MetaApiError);
    expect(error).toMatchObject({ reason: "forbidden", kind: "permission", message: ZERNIO_MESSAGES.forbidden, httpStatus: 403 });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("/ads/:id/media");
    for (const secret of [SECRET_TEXT, KEY, "998877", "acc1"]) expect(logged).not.toContain(secret);
  });

  it("retries a brief 5xx, then gives up", async () => {
    let attempts = 0;
    const passing = setup(() => (++attempts < 3 ? { status: 503 } : { body: { accounts: [] } }));
    await expect(passing.client.listAdAccounts("acc1")).resolves.toEqual([]);
    expect(passing.sleeps).toEqual([1_000, 3_000]);

    const down = setup(() => ({ status: 500 }));
    expect((await failure(down.client.listAdAccounts("acc1"))).reason).toBe("other");
    expect(down.calls).toHaveLength(3);
  });

  it("waits out a short Retry-After, and reports a long one as a throttle the sync backs off from", async () => {
    let attempts = 0;
    const short = setup(() => (++attempts === 1 ? { status: 429, headers: { "Retry-After": "5" } } : { body: { accounts: [] } }));
    await short.client.listAdAccounts("acc1");
    expect(short.sleeps).toEqual([5_000]);

    const long = setup(() => ({ status: 429, headers: { "Retry-After": "600" } }));
    const error = await failure(long.client.listAdAccounts("acc1"));
    expect(error).toMatchObject({ kind: "throttle", reason: "throttled", retryAfterSeconds: 600 });
    expect(long.sleeps).toEqual([]);
    expect(long.onUsage).toHaveBeenCalledWith(expect.objectContaining({ regainAccessMinutes: 10, maxUtilPct: 100 }));
  });

  it("does not retry an answer that won't change, or one it can't read", async () => {
    const refused = setup(() => ({ status: 404 }));
    expect((await failure(refused.client.listAdAccounts("acc1"))).reason).toBe("not_found");
    expect(refused.calls).toHaveLength(1);

    const odd = setup(() => ({ body: { accounts: "Acme" } }));
    expect((await failure(odd.client.listAdAccounts("acc1"))).reason).toBe("other");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Acme");
  });
});

describe("ensureProfile", () => {
  it("creates a profile named only by the random id", async () => {
    const { client, calls } = setup(() => ({ status: 201, body: { profile: { _id: PROFILE } } }));
    await expect(client.ensureProfile("ext-1")).resolves.toBe(PROFILE);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/profiles", body: { name: "Vayu ext-1", externalId: "ext-1" } });
    expect(calls[0]?.headers.get("idempotency-key")).toBe("ext-1");
  });

  it("finds its own profile after a conflict, and never takes another one", async () => {
    const own = setup((c) =>
      c.method === "POST"
        ? { status: 409 }
        : { body: { profiles: [{ _id: "other", externalId: "ext-2" }, { _id: PROFILE, externalId: "ext-1" }] } },
    );
    await expect(own.client.ensureProfile("ext-1")).resolves.toBe(PROFILE);
    expect(own.calls[1]?.query).toEqual({ externalId: "ext-1" });

    const foreign = setup((c) => (c.method === "POST" ? { status: 409 } : { body: { profiles: [{ _id: "other", externalId: "ext-2" }, { _id: "plain" }] } }));
    expect((await failure(foreign.client.ensureProfile("ext-1"))).reason).toBe("conflict");
  });
});

describe("startLogin", () => {
  const redirectUrl = "https://app.example.com/api/meta/zernio/callback?vayu_state=s";
  const start = (client: ReturnType<typeof setup>["client"]) => client.startLogin({ profileId: PROFILE, redirectUrl });

  it("asks for the read-only Business Login", async () => {
    const { client, calls, fetchImpl } = setup(() => ({ status: 201, body: { id: "c1", authUrl: "https://www.facebook.com/v25.0/dialog/oauth?x=1" } }));
    await expect(start(client)).resolves.toBe("https://www.facebook.com/v25.0/dialog/oauth?x=1");
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe("https://api.zernio.com/v2/connections");
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: "POST", redirect: "error" });
    // Exactly these: no write access, no Page, no `force`.
    expect(calls[0]?.body).toEqual({ platform: "metaads", profileId: PROFILE, loginMode: "business", access: "ads_read", redirectUrl });
  });

  it.each(["https://evil.example/login", "http://www.facebook.com/x", "https://facebook.com.evil.example/x", "https://notfacebook.com/x"])(
    "never sends anyone to %s",
    async (authUrl) => {
      const { client } = setup(() => ({ status: 201, body: { authUrl } }));
      expect((await failure(start(client))).reason).toBe("other");
    },
  );

  it.each([
    [402, "payment_required", "account_problem"],
    [403, "ads_addon_required", "account_problem"],
    [401, "reconnect_required", "reconnect"],
  ])("reads v2's nested error code: %i %s", async (status, code, reason) => {
    const { client } = setup(() => ({ status, body: { error: { code, message: SECRET_TEXT } } }));
    expect((await failure(start(client))).reason).toBe(reason);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain(code);
    expect(logged).not.toContain(SECRET_TEXT);
  });
});

describe("logins and ad accounts", () => {
  it("lists only working Meta ads logins of this very profile", async () => {
    const row = { platform: "metaads", profileId: PROFILE, isActive: true };
    const { client } = setup(() => ({
      body: {
        accounts: [
          { ...row, _id: "good", parentAccountId: "page" },
          { ...row, _id: "goodToo", profileId: { _id: PROFILE, name: "x" } },
          { ...row, _id: "foreign", profileId: "profileB" },
          { ...row, _id: "page", platform: "facebook" },
          { ...row, _id: "off", isActive: false },
          { ...row, _id: "expired", needsReconnection: true },
        ],
      },
    }));
    await expect(client.listLogins(PROFILE)).resolves.toEqual([
      { id: "good", parentAccountId: "page" },
      { id: "goodToo", parentAccountId: null },
    ]);
  });

  it("cleans the ad account list and finds only the exact account", async () => {
    const { client } = setup(() => ({
      body: { accounts: [{ id: "act_1", name: " Main ", currency: "inr", accountStatus: 1, timezoneName: "Asia/Kolkata" }, { id: "act_2", currency: "rupees", selectable: false }, { id: "bad" }] },
    }));
    const [first, second, ...rest] = await client.listAdAccounts("acc1");
    expect(first).toEqual({ id: "act_1", name: "Main", currency: "INR", accountStatus: 1, timezoneName: "Asia/Kolkata", selectable: true });
    expect(second).toMatchObject({ id: "act_2", name: null, currency: null, selectable: false });
    expect(rest).toEqual([]);
    await expect(client.findAdAccount({ accountId: "acc1", adAccountId: "act_9" })).resolves.toBeNull();
  });
});

describe("insightsPages", () => {
  const args = { accountId: "acc1", adAccountId: "act_1", since: "2026-12-01", until: "2026-12-07", fields: ["ad_id", "spend"] };

  it("asks for daily ad rows and follows the cursor", async () => {
    const { client, calls } = setup((c) =>
      c.query.after === undefined ? { body: { data: [{ ad_id: "1" }], paging: { after: "next" } } } : { body: { data: [{ ad_id: "2" }], paging: {} } },
    );
    await expect(pagesOf(client.insightsPages(args))).resolves.toEqual([[{ ad_id: "1" }], [{ ad_id: "2" }]]);
    expect(calls[0]?.query).toEqual({
      accountId: "acc1",
      objectId: "act_1",
      level: "ad",
      timeIncrement: "1",
      fromDate: "2026-12-01",
      toDate: "2026-12-07",
      fields: "ad_id,spend",
      useUnifiedAttributionSetting: "true",
      limit: "500",
    });
    expect(calls[1]?.query.after).toBe("next");
  });

  it("halves a page Meta calls too large, down to a floor", async () => {
    const works = setup((c) => (Number(c.query.limit) > 125 ? { status: 400, body: { code: "query_too_large" } } : { body: { data: [] } }));
    await pagesOf(works.client.insightsPages(args));
    expect(works.calls.map((c) => c.query.limit)).toEqual(["500", "250", "125"]);

    const never = setup(() => ({ status: 400, body: { code: "query_too_large" } }));
    expect((await failure(pagesOf(never.client.insightsPages(args)))).reason).toBe("too_large");
    expect(never.calls.at(-1)?.query.limit).toBe("25");
  });

  it("ends on a repeated cursor, and fails rather than cutting the data short at the page limit", async () => {
    const loop = setup(() => ({ body: { data: [], paging: { after: "same" } } }));
    await expect(pagesOf(loop.client.insightsPages(args))).resolves.toHaveLength(2);

    let n = 0;
    const endless = setup(() => ({ body: { data: [], paging: { after: `c${++n}` } } }));
    expect((await failure(pagesOf(endless.client.insightsPages({ ...args, maxPages: 3 })))).reason).toBe("too_large");
  });
});

describe("ads and logins", () => {
  it("keeps only the asked ads of the asked ad account", async () => {
    const { client, calls } = setup(() => ({
      body: {
        ads: [
          { platformAdId: "1", platformAdAccountId: "act_1", name: "A", creative: { creativeId: "c", videoId: "", thumbnailUrl: 5 } },
          { platformAdId: "2", platformAdAccountId: "act_OTHER" },
          { platformAdId: "3", platformAdAccountId: "act_1" },
          { nonsense: true },
        ],
      },
    }));
    const ads = await client.listAds({ accountId: "acc1", adAccountId: "act_1", metaAdIds: ["1", "2"] });
    expect(ads).toEqual([expect.objectContaining({ platformAdId: "1", name: "A", creative: expect.objectContaining({ creativeId: "c", videoId: null, thumbnailUrl: null }) })]);
    expect(calls[0]?.query).toMatchObject({ accountId: "acc1", adAccountId: "act_1", platformAdId: "1,2" });
  });

  it("treats a login that is already gone as removed, and reports any other failure", async () => {
    const gone = setup(() => ({ status: 404 }));
    await expect(gone.client.removeLogin("acc1")).resolves.toBeUndefined();
    expect(gone.calls[0]).toMatchObject({ method: "DELETE", path: "/accounts/acc1" });
    const busy = setup(() => ({ status: 500 }));
    expect((await failure(busy.client.removeLogin("acc1"))).reason).toBe("other");
  });

  it("lists every login of the asked profile only, whatever its platform or health", async () => {
    const { client, calls } = setup(() => ({
      body: {
        accounts: [
          { _id: "a1", profileId: PROFILE, platform: "metaads", isActive: false },
          { _id: "a2", profileId: { _id: PROFILE }, platform: "facebook" },
          { _id: "a3", profileId: "someone-else", platform: "metaads" },
        ],
      },
    }));
    await expect(client.listProfileAccountIds(PROFILE)).resolves.toEqual(["a1", "a2"]);
    expect(calls[0]?.query).toMatchObject({ profileId: PROFILE });
    await expect(setup(() => ({ status: 404 })).client.listProfileAccountIds(PROFILE)).resolves.toEqual([]);
    expect((await failure(setup(() => ({ status: 500 })).client.listProfileAccountIds(PROFILE))).reason).toBe("other");
  });

  it("removes a profile, and never names it in an error", async () => {
    const gone = setup(() => ({ status: 404 }));
    await expect(gone.client.removeProfile("prof1")).resolves.toBeUndefined();
    expect(gone.calls[0]).toMatchObject({ method: "DELETE", path: "/profiles/prof1" });
    const refused = await failure(setup(() => ({ status: 400 })).client.removeProfile("prof1"));
    expect(`${refused.message} ${JSON.stringify(refused)}`).not.toContain("prof1");
  });
});
