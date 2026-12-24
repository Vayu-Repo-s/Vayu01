import "server-only";
import { z } from "zod";
import type { UserClient } from "@/lib/api/http";

/** Link reads and the attach request (Assign). Writes go through RLS as the signed-in Owner/Admin. */

export const LINK_COLUMNS =
  "id, workspace_id, editor_id, product_id, role, scope, source, campaign_id, ad_set_id, ad_id, assigned_by, assigned_at, unlinked_at, unlinked_by";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const editorRoleSchema = z.enum(["hook", "full", "body", "cta"]);

export const linkTargetSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("campaign"), id }),
  z.strictObject({ scope: z.literal("ad_set"), id }),
  z.strictObject({ scope: z.literal("ad"), id }),
]);
export type LinkTarget = z.infer<typeof linkTargetSchema>;

/** `product_id` is optional: omitted or null links the editor alone, and the workspace targets apply. */
export const attachSchema = z
  .strictObject({
    target: linkTargetSchema,
    editor_id: id,
    product_id: id.nullable().optional(),
    role: editorRoleSchema,
  })
  .transform(({ product_id, ...rest }) => ({ ...rest, product_id: product_id ?? null }));

/** The scope's target column, with the other two null (the table's scope check). */
export function targetColumns(target: LinkTarget): { campaign_id: number | null; ad_set_id: number | null; ad_id: number | null } {
  switch (target.scope) {
    case "campaign":
      return { campaign_id: target.id, ad_set_id: null, ad_id: null };
    case "ad_set":
      return { campaign_id: null, ad_set_id: target.id, ad_id: null };
    case "ad":
      return { campaign_id: null, ad_set_id: null, ad_id: target.id };
    default: {
      const unreachable: never = target;
      return unreachable;
    }
  }
}

export type TargetColumn = "campaign_id" | "ad_set_id" | "ad_id";

export const TARGET_COLUMN: Record<LinkTarget["scope"], TargetColumn> = {
  campaign: "campaign_id",
  ad_set: "ad_set_id",
  ad: "ad_id",
};

export const TARGET_LABEL: Record<LinkTarget["scope"], string> = { campaign: "Campaign", ad_set: "Ad set", ad: "Ad" };

/** Does the target exist in this workspace? RLS also limits campaigns/ad sets/ads to Owner/Admin. */
export async function targetExists({
  supabase,
  workspaceId,
  target,
}: {
  supabase: UserClient;
  workspaceId: number;
  target: LinkTarget;
}): Promise<{ kind: "ok"; exists: boolean } | { kind: "error" }> {
  const read = () => {
    switch (target.scope) {
      case "campaign":
        return supabase.from("campaigns").select("id").eq("id", target.id).eq("workspace_id", workspaceId).maybeSingle();
      case "ad_set":
        return supabase.from("ad_sets").select("id").eq("id", target.id).eq("workspace_id", workspaceId).maybeSingle();
      case "ad":
        return supabase.from("ads").select("id").eq("id", target.id).eq("workspace_id", workspaceId).maybeSingle();
      default: {
        const unreachable: never = target;
        return unreachable;
      }
    }
  };
  const { data, error } = await read();
  if (error) return { kind: "error" };
  return { kind: "ok", exists: data !== null };
}
