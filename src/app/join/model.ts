import { z } from "zod";
import { formatJoinCode, isJoinCode, normalizeJoinCode } from "@/lib/validation/join-code";

export type JoinLevel = "editor" | "intern";

export type JoinInput = {
  code: string;
  displayName: string;
  level: JoinLevel;
};

export type ValidatedJoinPayload = {
  code: string;
  display_name: string;
  level: JoinLevel;
};

export type JoinValidationResult =
  | { ok: true; value: ValidatedJoinPayload }
  | { ok: false; field: "code" | "display_name" | "level"; message: string };

export type JoinOutcomeState =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "joined"; workspaceId: number; editorId: number; level: JoinLevel }
  | { kind: "invalid_code"; message: string }
  | { kind: "already_member"; message: string }
  | { kind: "editor_profile_exists"; message: string }
  | { kind: "throttled"; retryAfterSeconds: number; message: string }
  | { kind: "unauthorized" }
  | { kind: "error"; message: string };

const joinSuccessSchema = z.object({
  workspace_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  role: z.literal("editor"),
  editor_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  level: z.enum(["editor", "intern"]),
});

const joinErrorBodySchema = z.object({
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
      reason: z.string().optional(),
      retry_after_seconds: z.number().int().positive().optional(),
    })
    .optional(),
});

/** Validates and normalizes the join form before posting to /api/join. */
export function validateJoinInput(input: {
  code: string;
  displayName: string;
  level: string;
}): JoinValidationResult {
  const normalizedCode = normalizeJoinCode(input.code);
  if (!isJoinCode(normalizedCode)) {
    return {
      ok: false,
      field: "code",
      message: "Enter a valid 12-character admin code (e.g. XXXX-XXXX-XXXX).",
    };
  }

  const displayName = input.displayName.trim();
  if (displayName.length === 0) {
    return {
      ok: false,
      field: "display_name",
      message: "Enter your display name.",
    };
  }
  if (displayName.length > 120 || displayName.includes("\u0000")) {
    return {
      ok: false,
      field: "display_name",
      message: "Keep your display name under 120 characters.",
    };
  }

  if (input.level !== "editor" && input.level !== "intern") {
    return {
      ok: false,
      field: "level",
      message: "Choose either Editor or Intern.",
    };
  }

  return {
    ok: true,
    value: {
      code: normalizedCode,
      display_name: displayName,
      level: input.level,
    },
  };
}

/** Formats a raw input on blur when it normalizes to a valid 12-character code. */
export function formatJoinCodeOnBlur(raw: string): string {
  const normalized = normalizeJoinCode(raw);
  return isJoinCode(normalized) ? formatJoinCode(normalized) : raw;
}

/** Human-readable wait duration for rate-limited join attempts. */
export function formatRetryAfter(seconds: number): string {
  const clamped = Math.max(1, Math.ceil(seconds));
  if (clamped < 60) {
    return `${clamped} ${clamped === 1 ? "second" : "seconds"}`;
  }
  const minutes = Math.floor(clamped / 60);
  const remainder = clamped % 60;
  const minuteLabel = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  if (remainder === 0) return minuteLabel;
  return `${minuteLabel} ${remainder} ${remainder === 1 ? "second" : "seconds"}`;
}

function parseRetryAfterHeader(header: string | null | undefined): number | null {
  if (!header || !/^\d+$/.test(header.trim())) return null;
  const parsed = Number(header.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Maps a POST /api/join HTTP response to a discriminated UI state. */
export function parseJoinApiResponse(
  status: number,
  body: unknown,
  retryAfterHeader?: string | null,
): JoinOutcomeState {
  if (status === 401) {
    return { kind: "unauthorized" };
  }

  if (status === 201) {
    const parsed = joinSuccessSchema.safeParse(body);
    if (!parsed.success) {
      return { kind: "error", message: "Unexpected response from server. Please try again." };
    }
    return {
      kind: "joined",
      workspaceId: parsed.data.workspace_id,
      editorId: parsed.data.editor_id,
      level: parsed.data.level,
    };
  }

  const parsedError = joinErrorBodySchema.safeParse(body);
  const err = parsedError.success ? parsedError.data.error : undefined;

  if (status === 404 && err?.reason === "join_code_invalid") {
    return {
      kind: "invalid_code",
      message:
        err.message ||
        "This admin code is invalid or has been turned off. Ask an Admin for the current code.",
    };
  }

  if (status === 409 && err?.reason === "already_member") {
    return {
      kind: "already_member",
      message: err.message || "You’re already a member of this workspace.",
    };
  }

  if (status === 409 && err?.reason === "editor_profile_exists") {
    return {
      kind: "editor_profile_exists",
      message:
        err.message ||
        "You already have an Editor profile in this workspace. Ask an Admin to check your access.",
    };
  }

  if (status === 429 && err?.reason === "join_code_throttled") {
    const retryAfterSeconds =
      err.retry_after_seconds ?? parseRetryAfterHeader(retryAfterHeader) ?? 60;
    return {
      kind: "throttled",
      retryAfterSeconds,
      message: `Too many wrong codes. Wait ${formatRetryAfter(retryAfterSeconds)} and try again.`,
    };
  }

  if (status === 429) {
    const retryAfterSeconds =
      err?.retry_after_seconds ?? parseRetryAfterHeader(retryAfterHeader) ?? 60;
    return {
      kind: "throttled",
      retryAfterSeconds,
      message: `Too many attempts. Wait ${formatRetryAfter(retryAfterSeconds)} and try again.`,
    };
  }

  if (status === 400) {
    return {
      kind: "error",
      message: err?.message || "Check your details and try again.",
    };
  }

  return {
    kind: "error",
    message: err?.message || "Could not join the workspace. Please try again.",
  };
}
