import { z } from "zod";

export type JoinCodeStatus = {
  enabled: boolean;
  rotated_at: string | null;
  disabled_at: string | null;
};

export type RotatedJoinCode = {
  code: string;
  enabled: true;
  rotated_at: string;
};

export type JoinCodeConfirmAction = "none" | "rotate" | "disable";

const joinCodeStatusSchema = z.object({
  enabled: z.boolean(),
  rotated_at: z.string().min(1).nullable(),
  disabled_at: z.string().min(1).nullable(),
});

const rotatedJoinCodeSchema = z.object({
  code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/),
  enabled: z.literal(true),
  rotated_at: z.string().min(1),
});

/** Builds the shareable join URL without ever embedding a code in the query or hash. */
export function buildJoinUrl(origin: string): string {
  if (!origin) return "/join";
  try {
    return new URL("/join", origin).href;
  } catch {
    return "/join";
  }
}

export function parseJoinCodeStatusResponse(data: unknown): JoinCodeStatus | null {
  const parsed = joinCodeStatusSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

export function parseRotatedJoinCodeResponse(data: unknown): RotatedJoinCode | null {
  const parsed = rotatedJoinCodeSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

export function formatJoinCodeTimestamp(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ms));
}

/** Resolves the button confirmation flow before mutating an active join code. */
export function nextConfirmAction({
  enabled,
  requested,
}: {
  enabled: boolean;
  requested: "generate" | "disable";
}): { mode: "execute" } | { mode: "confirm"; action: Exclude<JoinCodeConfirmAction, "none"> } {
  if (requested === "disable") {
    return { mode: "confirm", action: "disable" };
  }
  return enabled ? { mode: "confirm", action: "rotate" } : { mode: "execute" };
}
