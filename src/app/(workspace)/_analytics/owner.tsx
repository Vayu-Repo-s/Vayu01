import { notFound, redirect } from "next/navigation";
import { currentWorkspace } from "../membership";
import { Dashboard } from "./dashboard";

export async function OwnerAnalytics({ params }: { params?: Promise<{ editorId: string }> }) {
  const { role, id } = await currentWorkspace();
  if (role !== "owner" && role !== "admin") redirect("/my-performance");
  const editorId = (await params)?.editorId;
  if (params && (!editorId || !/^[1-9]\d*$/.test(editorId) || !Number.isSafeInteger(Number(editorId))))
    notFound();
  return (
    <Dashboard key={id} workspace={id} editorId={editorId} today={new Date().toISOString().slice(0, 10)} />
  );
}
