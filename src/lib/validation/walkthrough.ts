/** Zod schemas for the first-time walkthrough. Client-safe. */
import { z } from "zod";
import { ALL_WALKTHROUGH_STEPS, WALKTHROUGH_STATUSES, WALKTHROUGH_STEPS, type WalkthroughRole } from "@/lib/walkthrough/steps";

export { WALKTHROUGH_STATUSES, WALKTHROUGH_STEPS, type WalkthroughRole, type WalkthroughStatus, type WalkthroughStep } from "@/lib/walkthrough/steps";

const stepSchema = z.enum(ALL_WALKTHROUGH_STEPS);

/**
 * Body of PATCH /walkthrough for one role. A field left out keeps its value;
 * completed_steps replaces the whole list ([] restarts the walkthrough).
 */
export function walkthroughPatchSchema(role: WalkthroughRole) {
  const steps = WALKTHROUGH_STEPS[role];
  return z
    .strictObject({
      status: z.enum(WALKTHROUGH_STATUSES).optional(),
      completed_steps: z
        .array(z.enum(steps, `Use only these steps: ${steps.join(", ")}.`))
        .max(steps.length)
        .refine((list) => new Set(list).size === list.length, "List each step once.")
        .optional(),
    })
    .refine((body) => body.status !== undefined || body.completed_steps !== undefined, "Send status, completed_steps or both.");
}
export type WalkthroughPatch = z.infer<ReturnType<typeof walkthroughPatchSchema>>;

/** What GET and PATCH /walkthrough answer. */
export const walkthroughSchema = z.strictObject({
  role: z.enum(["owner", "admin", "editor"]),
  status: z.enum(WALKTHROUGH_STATUSES),
  completed_steps: z.array(stepSchema),
  available_steps: z.array(stepSchema),
  /** Null until the member's first change. */
  updated_at: z.string().nullable(),
});
export type Walkthrough = z.infer<typeof walkthroughSchema>;

/** The stored columns the API reads. Steps may belong to a role the member had before. */
export const walkthroughRowSchema = z.object({
  status: z.enum(WALKTHROUGH_STATUSES),
  completed_steps: z.array(stepSchema),
  updated_at: z.string(),
});
export type WalkthroughRow = z.infer<typeof walkthroughRowSchema>;
