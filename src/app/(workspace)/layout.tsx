import { Suspense } from "react";
import { isHttpsUrl } from "@/lib/validation/https-url";
import { listMyWorkspaces } from "@/lib/workspaces/selection";
import { LeaderboardPeriod } from "./_leaderboard/period";
import { workspaceAvatar } from "./_manage/avatar";
import { currentWorkspace } from "./membership";
import {
  WorkspaceShell,
  type SidebarRosterEditor,
  type SignedInProfile,
} from "./shell";

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <Suspense
      fallback={
        <p role="status" className="m-auto text-sm text-muted-foreground">
          Opening workspace…
        </p>
      }
    >
      <Shell>{children}</Shell>
    </Suspense>
  );
}

function emailHandle(email: string | null): string | null {
  if (!email) return null;
  const local = email.split("@")[0]?.trim();
  return local || null;
}

async function Shell({ children }: { children: React.ReactNode }) {
  const { supabase, id, role, userId } = await currentWorkspace();
  const [{ data, error }, claimsResult, workspaceList] = await Promise.all([
    supabase.from("workspaces").select("name").eq("id", id).single(),
    supabase.auth.getClaims(),
    listMyWorkspaces({ supabase, userId }),
  ]);
  if (error) throw new Error("Unable to open workspace.");
  const today = new Date().toISOString().slice(0, 10);

  const claims = claimsResult.data?.claims;
  const workspaces =
    workspaceList.kind === "ok" && workspaceList.workspaces.length > 0
      ? workspaceList.workspaces
      : [{ id, name: data.name, role }];
  const email = typeof claims?.email === "string" ? claims.email : null;
  const rawMeta =
    claims &&
    typeof claims === "object" &&
    "user_metadata" in claims &&
    claims.user_metadata &&
    typeof claims.user_metadata === "object"
      ? claims.user_metadata
      : null;
  const metaName =
    rawMeta && "full_name" in rawMeta && typeof rawMeta.full_name === "string" && rawMeta.full_name.trim()
      ? rawMeta.full_name.trim()
      : rawMeta && "name" in rawMeta && typeof rawMeta.name === "string" && rawMeta.name.trim()
        ? rawMeta.name.trim()
        : null;
  const metaAvatar =
    rawMeta && "avatar_url" in rawMeta && typeof rawMeta.avatar_url === "string" && isHttpsUrl(rawMeta.avatar_url)
      ? rawMeta.avatar_url
      : null;

  let syncedAt: string | null = null;
  let roster: SidebarRosterEditor[] = [];
  let profile: SignedInProfile = {
    displayName: metaName ?? emailHandle(email) ?? (role === "editor" ? "Editor" : "Workspace admin"),
    email,
    avatarUrl: metaAvatar,
  };

  if (role === "editor") {
    // Strictly non-financial own-profile read only; never query manager tables.
    if (userId) {
      const ownEditor = await supabase
        .from("editors")
        .select("display_name, avatar_url")
        .eq("workspace_id", id)
        .eq("user_id", userId)
        .eq("is_active", true)
        .maybeSingle();
      if (ownEditor.data) {
        profile = {
          displayName: ownEditor.data.display_name || profile.displayName,
          email,
          avatarUrl: workspaceAvatar(ownEditor.data.avatar_url, id) ?? metaAvatar,
        };
      }
    }
  } else {
    const [connection, metrics, activeEditors] = await Promise.all([
      supabase
        .from("meta_connections")
        .select("last_synced_at")
        .eq("workspace_id", id)
        .order("last_synced_at", { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle(),
      // CSV imports update metric rows independently of Meta connections.
      supabase
        .from("ad_daily_metrics")
        .select("synced_at")
        .eq("workspace_id", id)
        .order("synced_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabase
        .from("editors")
        .select("id, display_name, level, avatar_url, user_id")
        .eq("workspace_id", id)
        .eq("is_active", true)
        .order("display_name", { ascending: true })
        .order("id", { ascending: true })
        .limit(500),
    ]);
    syncedAt = connection.data?.last_synced_at ?? null;
    const imported = metrics.data?.synced_at;
    if (imported && (!syncedAt || Date.parse(imported) > Date.parse(syncedAt))) {
      syncedAt = imported;
    }

    const rows = activeEditors.data ?? [];
    roster = rows.map((row) => ({
      id: row.id,
      displayName: row.display_name,
      level: row.level,
      avatarUrl: workspaceAvatar(row.avatar_url, id),
    }));
    const linkedOwn = userId ? rows.find((row) => row.user_id === userId) : undefined;
    if (linkedOwn) {
      profile = {
        displayName: linkedOwn.display_name || profile.displayName,
        email,
        avatarUrl: workspaceAvatar(linkedOwn.avatar_url, id) ?? metaAvatar,
      };
    }
  }

  return (
    <WorkspaceShell
      workspaceId={id}
      workspaceName={data.name}
      role={role}
      workspaces={workspaces}
      profile={profile}
      roster={roster}
      syncedAt={syncedAt}
      leaderboardPeriod={
        <Suspense fallback={null}>
          <LeaderboardPeriod today={today} canManage={role !== "editor"} />
        </Suspense>
      }
    >
      {children}
    </WorkspaceShell>
  );
}
