import { redirect } from "next/navigation";
import { editorSpendSummarySchema, type EditorSpendSummary } from "@/lib/validation/editor-spend";
import { currentWorkspace } from "../membership";
import { OverviewDashboard } from "./dashboard";

export async function OverviewGate() {
  const { supabase, id, role } = await currentWorkspace();
  if (role !== "owner" && role !== "admin") redirect("/my-performance");

  let editorSpend: EditorSpendSummary | null = null;
  if (supabase && typeof supabase.rpc === "function") {
    const { data, error } = await supabase.rpc("get_editor_spend_summary", { p_workspace_id: id });
    if (!error && data !== null && data !== undefined) {
      const parsed = editorSpendSummarySchema.safeParse(data);
      if (parsed.success) editorSpend = parsed.data;
    }
  }

  const now = new Date();
  return (
    <OverviewDashboard
      key={id}
      workspace={id}
      today={now.toISOString().slice(0, 10)}
      initialNowMs={now.getTime()}
      editorSpend={editorSpend}
    />
  );
}
