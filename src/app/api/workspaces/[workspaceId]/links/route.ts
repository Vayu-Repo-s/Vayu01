import { NextResponse, type NextRequest } from "next/server";
import {
  apiError,
  databaseRuleError,
  parseId,
  queryFlag,
  readJson,
  requireWorkspaceManager,
  selectAll,
  writeErrorResponse,
} from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { attachSchema, LINK_COLUMNS, TARGET_COLUMN, TARGET_LABEL, targetColumns, targetExists } from "@/lib/connect/links";

/**
 * GET  /api/workspaces/:workspaceId/links (Owner/Admin)
 *      ?include_unlinked=true  also return unlinked (history) rows
 *      ?editor_id= / ?product_id=  narrow the list
 * POST /api/workspaces/:workspaceId/links (Owner/Admin): "Assign"
 *      Body: { target: { scope: "campaign"|"ad_set"|"ad", id }, editor_id, product_id?, role }
 *      product_id is optional (omitted or null): the editor is linked alone and
 *      the linked ads use the workspace targets.
 *
 * One active link per (target, role). Ads inherit Campaign and Ad Set links
 * (new ads too, at read time) and an Ad-level link overrides them for that
 * role: see the ad_editor_assignments view. The audit log
 * (editor_ad_link_events) is written by a database trigger.
 *
 * Responses: 201 created; 200 when the same editor + product (or the same
 * "no product") + role is already linked (idempotent; the link may be an
 * automatic one, source "auto_ai"); 409 when another editor/product holds
 * the role (unlink it first), including after losing a race to a
 * concurrent attach or the AI classifier; 404 unknown target/editor/product; 422 archived editor or product
 * (also enforced by a database trigger, so a concurrent archive can't slip
 * a link in).
 */

type Context = { params: Promise<{ workspaceId: string }> };

/** Same 422 as the database trigger's, so a race and a plain check look alike. */
const archived = (hint: "editor_archived" | "product_archived") =>
  databaseRuleError(hint) ?? apiError("unprocessable", "This record is archived.");


export async function GET(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const search = request.nextUrl.searchParams;
  const includeUnlinked = queryFlag(search.get("include_unlinked"));
  const editorParam = search.get("editor_id");
  const productParam = search.get("product_id");
  const editorId = editorParam === null ? null : parseId(editorParam);
  const productId = productParam === null ? null : parseId(productParam);
  if ((editorParam !== null && editorId === null) || (productParam !== null && productId === null)) {
    return apiError("invalid_request", "editor_id and product_id must be positive integers.");
  }

  const result = await selectAll((from, to) => {
    let query = supabase.from("editor_ad_links").select(LINK_COLUMNS).eq("workspace_id", workspaceId);
    if (!includeUnlinked) query = query.is("unlinked_at", null);
    if (editorId !== null) query = query.eq("editor_id", editorId);
    if (productId !== null) query = query.eq("product_id", productId);
    return query.order("id").range(from, to);
  });
  if (result.kind === "error") return apiError("server_error", "Could not load links.");
  return NextResponse.json({ links: result.rows });
}

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWritableManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const body = await readJson(request, attachSchema);
  if (body.kind === "error") return body.response;
  const { target, editor_id, product_id, role } = body.data;

  const found = await targetExists({ supabase, workspaceId, target });
  if (found.kind === "error") return apiError("server_error", "Could not load the target.");
  if (!found.exists) return apiError("not_found", `${TARGET_LABEL[target.scope]} not found.`);

  const [editor, product] = await Promise.all([
    supabase.from("editors").select("id, is_active").eq("id", editor_id).eq("workspace_id", workspaceId).maybeSingle(),
    product_id === null
      ? null
      : supabase.from("products").select("id, is_active").eq("id", product_id).eq("workspace_id", workspaceId).maybeSingle(),
  ]);
  if (editor.error || product?.error) return apiError("server_error", "Could not load the editor or product.");
  if (editor.data === null) return apiError("not_found", "Editor not found.");
  if (product !== null && product.data === null) return apiError("not_found", "Product not found.");
  if (!editor.data.is_active) return archived("editor_archived");
  if (product !== null && product.data?.is_active === false) return archived("product_archived");

  const findActive = () =>
    supabase
      .from("editor_ad_links")
      .select(LINK_COLUMNS)
      .eq("workspace_id", workspaceId)
      .eq("scope", target.scope)
      .eq(TARGET_COLUMN[target.scope], target.id)
      .eq("role", role)
      .is("unlinked_at", null)
      .maybeSingle();
  const label = TARGET_LABEL[target.scope].toLowerCase();
  // Same editor + product (null matches null) + role already active → 200 (idempotent); anyone else → 409.
  const answerExisting = (link: NonNullable<Awaited<ReturnType<typeof findActive>>["data"]>) =>
    link.editor_id === editor_id && link.product_id === product_id
      ? NextResponse.json({ link, created: false })
      : apiError("conflict", `This ${label} already has an active "${role}" link. Unlink it first to reassign.`, {
          existing_link: link,
        });

  const existing = await findActive();
  if (existing.error) return apiError("server_error", "Could not check existing links.");
  if (existing.data !== null) return answerExisting(existing.data);

  const { data, error } = await supabase
    .from("editor_ad_links")
    .insert({ workspace_id: workspaceId, editor_id, product_id, role, scope: target.scope, ...targetColumns(target) })
    .select(LINK_COLUMNS)
    .single();
  if (error) {
    if (error.code === "23505") {
      // Lost a race to a concurrent attach: answer as if it had come first.
      const winner = await findActive();
      if (winner.error) return apiError("server_error", "Could not check existing links.");
      if (winner.data !== null) return answerExisting(winner.data);
      return apiError("conflict", `This ${label} was just changed by someone else. Reload and try again.`);
    }
    // An archive between the checks above and the insert is caught by a
    // database trigger: 23514 + editor_archived / product_archived → 422.
    return writeErrorResponse({ error, conflictMessage: "This link already exists.", fallbackMessage: "Could not create the link." });
  }
  return NextResponse.json({ link: data, created: true }, { status: 201 });
}
