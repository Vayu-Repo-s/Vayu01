import { io } from "next/cache";
import { defaultLibraryQuery } from "@/lib/analytics/query";
import { loadCreativeLibrary } from "@/lib/creative-library/load";
import { currentWorkspace } from "../membership";
import { CreativeLibraryView } from "./view";

export async function CreativeLibraryGate() {
  await io();
  const { supabase, id, role } = await currentWorkspace();
  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  // Start initial read without awaiting so the page shell streams immediately.
  // Always use loadCreativeLibrary with the server-verified role (never readCreativeLibrary).
  const libraryPromise = loadCreativeLibrary({
    supabase,
    workspaceId: id,
    role,
    query: defaultLibraryQuery(now),
  })
    .then((res) => (res.kind === "ok" ? res.library : null))
    .catch(() => null);

  return (
    <CreativeLibraryView
      key={`${id}-${role}`}
      workspaceId={id}
      base={`/api/workspaces/${id}`}
      role={role}
      today={today}
      initialLibraryPromise={libraryPromise}
    />
  );
}
