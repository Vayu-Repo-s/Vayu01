import "server-only";
import { z } from "zod";
import {
  EDITOR_CHOICE_INSTRUCTIONS,
  EDITOR_PRESENT_INSTRUCTIONS,
  TYPESAFE_MODEL,
  editorCriterion,
} from "./questions";

/**
 * TypeSafe (`POST /v1/systemone`) client for the two ad-set questions.
 * Plain fetch, a 10 s timeout per request, a bounded retry on 429 / 529
 * (honouring Retry-After) and fixed, non-secret error messages. The API key
 * is only ever placed in the Authorization header: it is never logged,
 * returned or put in an error.
 */

export const TYPESAFE_URL = "https://api.typesafe.ai/v1/systemone";
export const TYPESAFE_TIMEOUT_MS = 10_000;
/** Retries after the first attempt, on 429 / 529 only. */
export const TYPESAFE_MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 30_000;
const BASE_RETRY_WAIT_MS = 1_000;

export type RosterEntry = { key: string; name: string };

export type TypesafeErrorReason =
  | "bad_request"
  | "unauthorized"
  | "payload_too_large"
  | "unprocessable"
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "network"
  | "invalid_response";

export type EditorAnswer =
  | {
      kind: "ok";
      /** answers.editor_present.noul, 0..1. */
      noul: number;
      /** answers.editor.choice when it is one of the roster keys, else null. */
      choice: string | null;
      /** answers.editor.probabilities[choice], 0..1; null without a valid choice. */
      choiceProbability: number | null;
    }
  | { kind: "error"; reason: TypesafeErrorReason; status: number | null; message: string };

const ERROR_MESSAGES: Record<TypesafeErrorReason, string> = {
  bad_request: "TypeSafe rejected the request (400).",
  unauthorized: "TypeSafe refused the API key (401). Check TYPESAFE_API_KEY.",
  payload_too_large: "The TypeSafe request was too large (413).",
  unprocessable: "TypeSafe could not process the request (422).",
  rate_limited: "TypeSafe is rate limiting or overloaded; try again later.",
  server_error: "TypeSafe had a server error.",
  timeout: "TypeSafe did not answer within 10 seconds.",
  network: "Could not reach TypeSafe.",
  invalid_response: "TypeSafe returned an unexpected response.",
};

const probability = z.number().min(0).max(1);

const responseSchema = z.object({
  answers: z.object({
    editor_present: z.object({ noul: probability }),
    editor: z.object({
      choice: z.string().nullable().optional(),
      probabilities: z.record(z.string(), probability).optional(),
    }),
  }),
});

export type SystemOneBody = {
  model: string;
  state: { ad_set_name: string; active_editors: RosterEntry[] };
  questions: {
    editor_present: { type: "noul"; instructions: string };
    editor: { type: "choice"; instructions: string; criteria: Record<string, string> };
  };
};

export function buildRequestBody({ adSetName, roster }: { adSetName: string; roster: readonly RosterEntry[] }): SystemOneBody {
  return {
    model: TYPESAFE_MODEL,
    state: { ad_set_name: adSetName, active_editors: roster.map(({ key, name }) => ({ key, name })) },
    questions: {
      editor_present: { type: "noul", instructions: EDITOR_PRESENT_INSTRUCTIONS },
      editor: {
        type: "choice",
        instructions: EDITOR_CHOICE_INSTRUCTIONS,
        criteria: Object.fromEntries(roster.map(({ key, name }) => [key, editorCriterion(name)])),
      },
    },
  };
}

/** Retry-After as seconds or an HTTP date; null when absent or unreadable. Capped at 30 s. */
export function retryAfterMs(header: string | null, now: number = Date.now()): number | null {
  if (header === null || header.trim() === "") return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0) * 1000, MAX_RETRY_WAIT_MS);
  const date = Date.parse(header);
  if (Number.isNaN(date)) return null;
  return Math.min(Math.max(date - now, 0), MAX_RETRY_WAIT_MS);
}

function reasonForStatus(status: number): TypesafeErrorReason {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
    case 403:
      return "unauthorized";
    case 413:
      return "payload_too_large";
    case 422:
      return "unprocessable";
    case 429:
    case 529:
      return "rate_limited";
    default:
      return status >= 500 ? "server_error" : "bad_request";
  }
}

const failure = (reason: TypesafeErrorReason, status: number | null): EditorAnswer => ({
  kind: "error",
  reason,
  status,
  message: ERROR_MESSAGES[reason],
});

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function askEditorQuestions({
  apiKey,
  adSetName,
  roster,
  fetchImpl = fetch,
  sleep = defaultSleep,
  timeoutMs = TYPESAFE_TIMEOUT_MS,
}: {
  apiKey: string;
  adSetName: string;
  roster: readonly RosterEntry[];
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): Promise<EditorAnswer> {
  const body = JSON.stringify(buildRequestBody({ adSetName, roster }));

  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(TYPESAFE_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return failure(timedOut ? "timeout" : "network", null);
    }

    if (response.status === 429 || response.status === 529) {
      await response.body?.cancel().catch(() => undefined);
      if (attempt >= TYPESAFE_MAX_RETRIES) return failure("rate_limited", response.status);
      await sleep(retryAfterMs(response.headers.get("retry-after")) ?? BASE_RETRY_WAIT_MS * 2 ** attempt);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return failure(reasonForStatus(response.status), response.status);
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      return failure("invalid_response", response.status);
    }
    const parsed = responseSchema.safeParse(json);
    if (!parsed.success) return failure("invalid_response", response.status);

    const { editor_present, editor } = parsed.data.answers;
    const choice = editor.choice && roster.some((entry) => entry.key === editor.choice) ? editor.choice : null;
    return {
      kind: "ok",
      noul: editor_present.noul,
      choice,
      choiceProbability: choice === null ? null : (editor.probabilities?.[choice] ?? null),
    };
  }
}
