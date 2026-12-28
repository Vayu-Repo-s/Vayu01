import "server-only";
import { z } from "zod";
import type { UserClient } from "@/lib/api/http";

/**
 * A workspace's billing state, from get_workspace_billing_v2 (migration
 * 20261228094729_freemium_cloud). An editor's row has `access` and NULLs.
 */

export const BILLING_STATUSES = ["trialing", "active", "past_due", "cancelled", "expired"] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];
export type BillingAccess = "full";
/** Only promo dates grant Cloud. Standard is a legacy database value. */
export const TRIAL_SOURCES = ["standard", "promo"] as const;

const accessSchema = z.literal("full");
const timestampSchema = z.iso.datetime({ offset: true });

const managerRowSchema = z.strictObject({
  has_cloud: z.boolean(),
  can_manage: z.literal(true),
  access: accessSchema,
  billed: z.boolean(),
  status: z.enum(BILLING_STATUSES).nullable(),
  trial_ends_at: timestampSchema.nullable(),
  current_period_end: timestampSchema.nullable(),
  cancel_at_period_end: z.boolean(),
  has_portal: z.boolean(),
  billed_in_other_workspace: z.boolean(),
  // Not returned by a database without Migration 30.
  trial_source: z.enum(TRIAL_SOURCES).nullable().default(null),
});

/** Anything but NULL beside `access` is a leak, and fails the parse. */
const editorRowSchema = z.strictObject({
  has_cloud: z.null(),
  can_manage: z.null(),
  access: accessSchema,
  billed: z.null(),
  status: z.null(),
  trial_ends_at: z.null(),
  current_period_end: z.null(),
  cancel_at_period_end: z.null(),
  has_portal: z.null(),
  billed_in_other_workspace: z.null(),
  trial_source: z.null().default(null),
});

const rowsSchema = z.tuple([z.union([managerRowSchema, editorRowSchema])]);

export type ManagerBilling = z.infer<typeof managerRowSchema>;

export type BillingState =
  | { kind: "manager"; billing: ManagerBilling }
  | { kind: "editor"; access: BillingAccess }
  | { kind: "not_found" }
  | { kind: "error" };

export async function getBillingState({
  supabase,
  workspaceId,
}: {
  supabase: UserClient;
  workspaceId: number;
}): Promise<BillingState> {
  const { data, error } = await supabase.rpc("get_workspace_billing_v2", { p_workspace_id: workspaceId });
  if (error) return { kind: error.code === "P0002" ? "not_found" : "error" };
  const parsed = rowsSchema.safeParse(data);
  if (!parsed.success) return { kind: "error" };
  const [row] = parsed.data;
  return row.can_manage === true ? { kind: "manager", billing: row } : { kind: "editor", access: row.access };
}
