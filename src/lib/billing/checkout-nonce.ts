import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkoutNonceSchema } from "./webhook";

export type CheckoutNonce = { kind: "ok"; nonce: string } | { kind: "error"; error: unknown };

/**
 * Remembers that this user starts a checkout for this workspace. The webhook
 * takes on a new subscription only with the nonce returned here. Never log it.
 * The caller must have checked that `userId` manages the workspace.
 */
export async function createCheckoutNonce({ workspaceId, userId }: { workspaceId: number; userId: string }): Promise<CheckoutNonce> {
  try {
    const { data, error } = await createAdminClient().rpc("create_billing_checkout_nonce", {
      p_workspace_id: workspaceId,
      p_user_id: userId,
    });
    if (error) return { kind: "error", error };
    const nonce = checkoutNonceSchema.safeParse(data);
    // Not the Zod error: it could quote the value.
    return nonce.success ? { kind: "ok", nonce: nonce.data } : { kind: "error", error: new Error("Unexpected checkout nonce.") };
  } catch (error) {
    return { kind: "error", error };
  }
}
