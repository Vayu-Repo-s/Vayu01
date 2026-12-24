import { redirect } from "next/navigation";
import { currentWorkspace } from "../membership";
import { OverviewDashboard } from "./dashboard";

export async function OverviewGate() {
  const { id, role } = await currentWorkspace();
  if (role !== "owner" && role !== "admin") redirect("/my-performance");
  const now = new Date();
  return (
    <OverviewDashboard
      key={id}
      workspace={id}
      today={now.toISOString().slice(0, 10)}
      initialNowMs={now.getTime()}
    />
  );
}
