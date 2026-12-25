import { redirect } from "next/navigation";
import { editorSpendSummarySchema, type EditorSpendSummary } from "@/lib/validation/editor-spend";
import { currentWorkspace } from "../membership";
import { OverviewDashboard } from "./dashboard";

export async function OverviewGate() {
  const { supabase, id, role } = await currentWorkspace();
  if (role !== "owner" && role !== "admin") redirect("/my-performance");

  // Start editor spend RPC without awaiting so Overview streams and begins
  // client catalog/period loading immediately. Owner/Admin only.
  const editorSpendPromise: Promise<EditorSpendSummary | null> =
    supabase && typeof supabase.rpc === "function"
      ? Promise.resolve(supabase.rpc("get_editor_spend_summary", { p_workspace_id: id }))
          .then(({ data, error }) => {
            if (error || data === null || data === undefined) return null;
            const parsed = editorSpendSummarySchema.safeParse(data);
            return parsed.success ? parsed.data : null;
          })
          .catch(() => null)
      : Promise.resolve(null);

  const now = new Date();
  return (
    <OverviewDashboard
      key={id}
      workspace={id}
      today={now.toISOString().slice(0, 10)}
      initialNowMs={now.getTime()}
      editorSpendPromise={editorSpendPromise}
    />
  );
}
