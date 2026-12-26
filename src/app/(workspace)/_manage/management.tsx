import { Suspense } from "react";
import { redirect } from "next/navigation";
import { cn } from "@/lib/utils";
import { BillingSettings } from "../_billing/view";
import { currentWorkspace } from "../membership";
import { Catalog, Team } from "./catalog";
import { Connect } from "./connect";
import { WorkspaceDanger } from "./delete-workspace";
import { Setup } from "./setup";

type Props = { section: "editors" | "team" | "assign" | "settings" };
export function Management(props: Props) {
  return (
    <Suspense fallback={null}>
      <ManagerGate {...props} />
    </Suspense>
  );
}
export async function ManagerGate({ section }: Props) {
  const { id, name, role, userId, workspaces } = await currentWorkspace();
  if (role !== "owner" && role !== "admin") redirect("/my-performance");
  const base = "/api/workspaces/" + id;
  return (
    <div
      key={id + "-" + role}
      className={cn(
        "mx-auto flex flex-col gap-6",
        section === "settings" ? "max-w-3xl" : "max-w-6xl",
      )}
    >
      <h1 className="text-2xl font-semibold tracking-tight">
        {
          {
            editors: "Editors",
            team: "Products & Team",
            assign: "Assign",
            settings: "Data & Settings",
          }[section]
        }
      </h1>
      {section === "editors" ? (
        <Catalog base={base} kind="editors" />
      ) : section === "team" ? (
        <Team base={base} owner={role === "owner"} currentUserId={userId} />
      ) : section === "assign" ? (
        <Connect base={base} role={role} />
      ) : (
        <Setup workspace={id} base={base} role={role} />
      )}
      {section === "settings" && (
        <Suspense fallback={null}><BillingSettings /></Suspense>
      )}
      {section === "settings" && role === "owner" && (
        <WorkspaceDanger workspace={{ id, name, role }} memberships={workspaces} />
      )}
    </div>
  );
}
