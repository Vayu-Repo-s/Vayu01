/** Zod schemas for in-app feedback and bug reports. Client-safe. */
import { z } from "zod";

export const FEEDBACK_KINDS = ["bug", "feature", "general"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_MESSAGE_MIN = 5;
export const FEEDBACK_MESSAGE_MAX = 2000;

// Tabs and line breaks are fine; other control characters aren't (Postgres can't store NUL).
const UNWANTED_CONTROL = /[^\P{Cc}\t\n\r]/u;

/** Body of POST /feedback. Lengths count characters as Postgres does, after trimming. */
export const feedbackSchema = z.strictObject({
  kind: z.enum(FEEDBACK_KINDS),
  message: z
    .string()
    .trim()
    .refine((value) => [...value].length >= FEEDBACK_MESSAGE_MIN, `Write at least ${FEEDBACK_MESSAGE_MIN} characters.`)
    .refine((value) => [...value].length <= FEEDBACK_MESSAGE_MAX, `Write at most ${FEEDBACK_MESSAGE_MAX} characters.`)
    .refine((value) => !UNWANTED_CONTROL.test(value), "The message contains characters that can't be saved."),
  /** The current pathname. The server keeps only its static segments. */
  route: z.string().max(2000).nullish(),
});
export type FeedbackInput = z.infer<typeof feedbackSchema>;

/** What POST /feedback answers. */
export const feedbackReceiptSchema = z.object({
  id: z.number().int().positive(),
  kind: z.enum(FEEDBACK_KINDS),
  created_at: z.string(),
});
export type FeedbackReceipt = z.infer<typeof feedbackReceiptSchema>;
