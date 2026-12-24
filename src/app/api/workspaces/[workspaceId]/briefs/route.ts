import { NextResponse, type NextRequest } from "next/server";
import {
  apiError,
  databaseRuleError,
  parseId,
  readJson,
  requireWorkspaceMember,
  selectAll,
} from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { BRIEF_COLUMNS, briefErrorResponse, briefStatusSchema, createBriefSchema } from "@/lib/briefs/briefs";
import { editorRoleSchema } from "@/lib/connect/links";

/**
 * GET  /api/workspaces/:workspaceId/briefs (any member)
 *      ?status= / ?editor_id= / ?product_id= / ?role=  narrow the list
 *      Owner/Admin see every brief of the workspace; an editor sees only
 *      their own (RLS), newest first.
 * POST /api/workspaces/:workspaceId/briefs (Owner/Admin): assign a brief
 *      Body: { editor_id, product_id, role, title, brief_url?, notes?, due_at? }
 *      Starts as "assigned" with assigned_at = now(). brief_url must be
 *      an https:// link.
 *
 * Responses: 201 created; 404 unknown editor/product; 422 archived editor or
 * product (also enforced by a database trigger, so a concurrent archive
 * can't slip a brief in).
 */

type Context = { params: Promise<{ workspaceId: string }> };

const archived = (hint: "editor_archived" | "product_archived") =>
  databaseRuleError(hint) ?? apiError("unprocessable", "This record is archived.");

export async function GET(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const search = request.nextUrl.searchParams;
  const editorParam = search.get("editor_id");
  const productParam = search.get("product_id");
  const statusParam = search.get("status");
  const roleParam = search.get("role");
  const editorId = editorParam === null ? null : parseId(editorParam);
  const productId = productParam === null ? null : parseId(productParam);
  if ((editorParam !== null && editorId === null) || (productParam !== null && productId === null)) {
    return apiError("invalid_request", "editor_id and product_id must be positive integers.");
  }
  const status = statusParam === null ? null : briefStatusSchema.safeParse(statusParam);
  if (status !== null && !status.success) return apiError("invalid_request", "Unknown status.");
  const role = roleParam === null ? null : editorRoleSchema.safeParse(roleParam);
  if (role !== null && !role.success) return apiError("invalid_request", "Unknown role.");

  const result = await selectAll((from, to) => {
    let query = supabase.from("briefs").select(BRIEF_COLUMNS).eq("workspace_id", workspaceId);
    if (editorId !== null) query = query.eq("editor_id", editorId);
    if (productId !== null) query = query.eq("product_id", productId);
    if (status !== null) query = query.eq("status", status.data);
    if (role !== null) query = query.eq("role", role.data);
    return query.order("assigned_at", { ascending: false }).order("id", { ascending: false }).range(from, to);
  });
  if (result.kind === "error") return apiError("server_error", "Could not load briefs.");
  return NextResponse.json({ briefs: result.rows });
}

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWritableManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const body = await readJson(request, createBriefSchema);
  if (body.kind === "error") return body.response;
  const { editor_id, product_id } = body.data;

  const [editor, product] = await Promise.all([
    supabase.from("editors").select("id, is_active").eq("id", editor_id).eq("workspace_id", workspaceId).maybeSingle(),
    supabase.from("products").select("id, is_active").eq("id", product_id).eq("workspace_id", workspaceId).maybeSingle(),
  ]);
  if (editor.error || product.error) return apiError("server_error", "Could not load the editor or product.");
  if (editor.data === null) return apiError("not_found", "Editor not found.");
  if (product.data === null) return apiError("not_found", "Product not found.");
  if (!editor.data.is_active) return archived("editor_archived");
  if (!product.data.is_active) return archived("product_archived");

  const { data, error } = await supabase
    .from("briefs")
    .insert({ ...body.data, workspace_id: workspaceId })
    .select(BRIEF_COLUMNS)
    .single();
  // An archive between the checks above and the insert is caught by a
  // database trigger: 23514 + editor_archived / product_archived → 422.
  if (error) return briefErrorResponse({ error, fallbackMessage: "Could not create the brief." });
  return NextResponse.json({ brief: data }, { status: 201 });
}
