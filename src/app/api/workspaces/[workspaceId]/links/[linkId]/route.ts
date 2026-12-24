import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, parseId, writeErrorResponse } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { LINK_COLUMNS } from "@/lib/connect/links";

/**
 * DELETE /api/workspaces/:workspaceId/links/:linkId (Owner/Admin): unlink.
 *
 * A soft delete: sets unlinked_at. The guard trigger sets unlinked_by to the
 * caller and refuses any other change; the audit trigger writes an
 * "unlinked" event. Ads that inherited this link fall back to the next
 * level up (Ad > Ad Set > Campaign) at once.
 * 404 unknown link; 409 already unlinked.
 */

type Context = { params: Promise<{ workspaceId: string; linkId: string }> };

const notFound = () => apiError("not_found", "Link not found.");

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const linkId = parseId(raw.linkId);
  if (linkId === null) return notFound();

  const { data, error } = await supabase
    .from("editor_ad_links")
    .update({ unlinked_at: new Date().toISOString() })
    .eq("id", linkId)
    .eq("workspace_id", workspaceId)
    .is("unlinked_at", null)
    .select(LINK_COLUMNS)
    .maybeSingle();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "This link changed meanwhile.", fallbackMessage: "Could not unlink." });
  }
  if (data !== null) return NextResponse.json({ link: data });

  // Nothing updated: tell "already unlinked" apart from "no such link".
  const current = await supabase
    .from("editor_ad_links")
    .select(LINK_COLUMNS)
    .eq("id", linkId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (current.error) return apiError("server_error", "Could not load the link.");
  if (current.data === null) return notFound();
  return apiError("conflict", "This link is already unlinked.", { link: current.data });
}
