import type { Metadata } from "next";
import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { SelectWorkspaceGate } from "./gate";

export const metadata: Metadata = { title: "Choose a workspace" };

export default function SelectWorkspacePage() {
  return (
    <Suspense fallback={<AccessStatus>Checking workspaces…</AccessStatus>}>
      <SelectWorkspaceGate />
    </Suspense>
  );
}
