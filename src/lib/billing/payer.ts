import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

export type PayerCustomer = { kind: "found"; customerId: string } | { kind: "none" } | { kind: "error"; error: unknown };

/**
 * The workspace's Dodo customer, when this user is who paid. No client may
 * read workspace_billing, so this uses the admin client: the caller must have
 * checked that `userId` is an Owner of the workspace.
 */
export async function findPayerCustomer({ workspaceId, userId }: { workspaceId: number; userId: string }): Promise<PayerCustomer> {
  try {
    const { data, error } = await createAdminClient()
      .from("workspace_billing")
      .select("dodo_customer_id, dodo_payer_user_id")
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (error) return { kind: "error", error };
    if (!data?.dodo_customer_id || data.dodo_payer_user_id !== userId) return { kind: "none" };
    return { kind: "found", customerId: data.dodo_customer_id };
  } catch (error) {
    return { kind: "error", error };
  }
}
