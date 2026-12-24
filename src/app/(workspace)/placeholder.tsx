import { Suspense } from "react";
import { redirect } from "next/navigation";
import {
  Empty,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
} from "@/components/ui/empty";
import {
  navigation,
  destination,
  type WorkspacePath,
} from "@/lib/workspaces/navigation";
import { currentWorkspace } from "./membership";

export function Placeholder({ path }: { path: WorkspacePath }) {
  return (
    <Suspense fallback={null}>
      <Section path={path} />
    </Suspense>
  );
}
async function Section({ path }: { path: WorkspacePath }) {
  const { role } = await currentWorkspace();
  const target = destination(role, path);
  if (target !== path) redirect(target);
  const title = navigation(role)[path];
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      <Empty className="mt-6 min-h-64 border border-dashed">
        <EmptyHeader>
          <EmptyTitle>Coming next</EmptyTitle>
          <EmptyDescription>
            {title} will be available in an upcoming release.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </>
  );
}
