import { io } from "next/cache";
import { currentWorkspace } from "../membership";
import { CreativeLibraryView } from "./view";

export async function CreativeLibraryGate() {
  await io();
  const { id, role } = await currentWorkspace();
  const today = new Date().toISOString().slice(0, 10);

  return (
    <CreativeLibraryView
      key={`${id}-${role}`}
      workspaceId={id}
      base={`/api/workspaces/${id}`}
      role={role}
      today={today}
    />
  );
}
