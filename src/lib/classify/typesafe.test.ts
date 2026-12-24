import { describe, expect, it, vi } from "vitest";
import { editorCriterion, editorIdFromKey, editorKey } from "./questions";
import { askEditorQuestions, buildRequestBody, retryAfterMs, TYPESAFE_URL } from "./typesafe";

const KEY = "ts_secret_key_123";
const roster = [{ key: "editor_500", name: "Karan Mehta" }];

const answers = (noul: number, choice: string | null, probabilities: Record<string, number> = {}) =>
  new Response(JSON.stringify({ answers: { editor_present: { noul }, editor: { choice, probabilities, confidence: 0.1 } } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const status = (code: number, headers: Record<string, string> = {}) => new Response("{}", { status: code, headers });

describe("questions", () => {
  it("builds roster keys and criteria", () => {
    expect(editorKey(500)).toBe("editor_500");
    expect(editorIdFromKey("editor_500")).toBe(500);
    expect(editorIdFromKey("editor_05")).toBeNull();
    expect(editorIdFromKey("500")).toBeNull();
    expect(editorCriterion("Karan Mehta")).toBe(
      "Karan Mehta (matches Karan or Karan Mehta; use only listed roster names, not unconfirmed initials)",
    );
    expect(editorCriterion(" Manish ")).toBe("Manish (matches Manish; use only listed roster names, not unconfirmed initials)");
  });
});

describe("buildRequestBody", () => {
  it("sends exactly the documented body", () => {
    expect(buildRequestBody({ adSetName: "Karan_Serum_V2", roster })).toEqual({
      model: "jev-1.16.0",
      state: { ad_set_name: "Karan_Serum_V2", active_editors: [{ key: "editor_500", name: "Karan Mehta" }] },
      questions: {
        editor_present: {
          type: "noul",
          instructions: "Does the ad set name clearly identify exactly one active workspace editor from the active_editors roster?",
        },
        editor: {
          type: "choice",
          instructions: "Which active workspace editor is identified by the ad set name?",
          criteria: {
            editor_500: "Karan Mehta (matches Karan or Karan Mehta; use only listed roster names, not unconfirmed initials)",
          },
        },
      },
    });
  });
});

describe("askEditorQuestions", () => {
  it("POSTs to systemone with the bearer key and reads noul, choice and probabilities[choice] (not confidence)", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => answers(0.93, "editor_500", { editor_500: 0.91 }));
    const result = await askEditorQuestions({ apiKey: KEY, adSetName: "Karan_Serum", roster, fetchImpl });
    expect(result).toEqual({ kind: "ok", noul: 0.93, choice: "editor_500", choiceProbability: 0.91 });

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(TYPESAFE_URL);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const sent: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "null");
    expect(Object.keys(sent ?? {})).toEqual(["model", "state", "questions"]);
    expect(sent).toEqual(buildRequestBody({ adSetName: "Karan_Serum", roster }));
  });

  it("drops a choice outside the roster", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => answers(0.9, "editor_999", { editor_999: 0.99 }));
    expect(await askEditorQuestions({ apiKey: KEY, adSetName: "x", roster, fetchImpl })).toEqual({
      kind: "ok",
      noul: 0.9,
      choice: null,
      choiceProbability: null,
    });
  });

  it.each([429, 529])("retries %i honouring Retry-After, then succeeds", async (code) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(status(code, { "retry-after": "2" }))
      .mockResolvedValueOnce(answers(0.9, "editor_500", { editor_500: 0.9 }));
    const sleep = vi.fn(async () => undefined);
    const result = await askEditorQuestions({ apiKey: KEY, adSetName: "x", roster, fetchImpl, sleep });
    expect(result.kind).toBe("ok");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("gives up after the bounded retries with backoff when Retry-After is absent", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => status(529));
    const sleep = vi.fn(async () => undefined);
    const result = await askEditorQuestions({ apiKey: KEY, adSetName: "x", roster, fetchImpl, sleep });
    expect(result).toMatchObject({ kind: "error", reason: "rate_limited", status: 529 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1000], [2000]]);
  });

  it.each([
    [400, "bad_request"],
    [401, "unauthorized"],
    [413, "payload_too_large"],
    [422, "unprocessable"],
    [500, "server_error"],
  ])("maps %i to %s without retrying or leaking the key", async (code, reason) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(`bad key ${KEY}`, { status: code }));
    const result = await askEditorQuestions({ apiKey: KEY, adSetName: "x", roster, fetchImpl });
    expect(result).toMatchObject({ kind: "error", reason, status: code });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports a timeout, a network error and an invalid body", async () => {
    const timeout = vi.fn<typeof fetch>(async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect(await askEditorQuestions({ apiKey: KEY, adSetName: "x", roster, fetchImpl: timeout })).toMatchObject({ reason: "timeout" });
    const network = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await askEditorQuestions({ apiKey: KEY, adSetName: "x", roster, fetchImpl: network })).toMatchObject({ reason: "network" });
    const invalid = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ answers: { editor_present: { noul: 2 } } })));
    expect(await askEditorQuestions({ apiKey: KEY, adSetName: "x", roster, fetchImpl: invalid })).toMatchObject({
      reason: "invalid_response",
    });
  });
});

describe("retryAfterMs", () => {
  it("reads seconds and HTTP dates, capped at 30 s", () => {
    const now = Date.parse("2026-12-21T00:00:00Z");
    expect(retryAfterMs("3", now)).toBe(3000);
    expect(retryAfterMs("600", now)).toBe(30_000);
    expect(retryAfterMs("Mon, 21 Dec 2026 00:00:05 GMT", now)).toBe(5000);
    expect(retryAfterMs(null, now)).toBeNull();
    expect(retryAfterMs("soon", now)).toBeNull();
  });
});
