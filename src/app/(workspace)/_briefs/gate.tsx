import { io } from "next/cache";
import { currentWorkspace } from "../membership";
import { AssignedBriefs, ManagerBriefs } from "./board";

export async function BriefsGate() {
  await io();
  const { id, role } = await currentWorkspace();
  const View = role === "owner" || role === "admin" ? ManagerBriefs : AssignedBriefs;
  return <View key={`${id}-${role}`} base={`/api/workspaces/${id}`} />;
}
