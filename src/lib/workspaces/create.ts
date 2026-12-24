import "server-only";
import { z } from "zod";
import { isBillingEnabled } from "@/lib/billing/config";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Creating a workspace: any signed-in user with a confirmed email, as often as
 * they like.
 *   - billing off (self-hosted): free, with no limit;
 *   - billing on: the first one starts the user's only 3-day trial, later ones
 *     are covered while that trial or a plan of theirs is live.
 */

export const createWorkspaceSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, "Enter a workspace name")
    .max(120, "Keep the name under 120 characters")
    .refine((value) => !value.includes("\u0000"), "must not contain NUL characters"),
});

const workspaceIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const selfServeSchema = z.tuple([
  z.object({
    workspace_id: workspaceIdSchema,
    trial_ends_at: z.iso.datetime({ offset: true }).nullable(),
    access: z.enum(["full", "paused"]),
  }),
]);

export type CreateWorkspaceResult =
  | { kind: "created"; workspaceId: number; access: "full" | "paused"; trialEndsAt: string | null }
  | { kind: "email_unconfirmed" }
  | { kind: "billing_required" }
  | { kind: "invalid_name" }
  | { kind: "error" };

function refusal(hint: string | undefined): CreateWorkspaceResult {
  switch (hint) {
    case "email_unconfirmed":
      return { kind: "email_unconfirmed" };
    case "billing_required":
      return { kind: "billing_required" };
    case "invalid_workspace_name":
      return { kind: "invalid_name" };
    default:
      return { kind: "error" };
  }
}

/** `userId` must be the verified caller: both RPCs run as the service role. */
export async function createWorkspace({ userId, name }: { userId: string; name: string }): Promise<CreateWorkspaceResult> {
  let admin: ReturnType<typeof createAdminClient>;
  try {
    admin = createAdminClient();
  } catch {
    return { kind: "error" };
  }

  if (!isBillingEnabled()) {
    const { data, error } = await admin.rpc("create_free_workspace", { p_user_id: userId, p_name: name });
    if (error) return refusal(error.hint);
    const id = workspaceIdSchema.safeParse(data);
    return id.success ? { kind: "created", workspaceId: id.data, access: "full", trialEndsAt: null } : { kind: "error" };
  }

  const { data, error } = await admin.rpc("create_self_serve_workspace", { p_user_id: userId, p_name: name });
  if (error) return refusal(error.hint);
  const parsed = selfServeSchema.safeParse(data);
  if (!parsed.success) return { kind: "error" };
  const [row] = parsed.data;
  return { kind: "created", workspaceId: row.workspace_id, access: row.access, trialEndsAt: row.trial_ends_at };
}
