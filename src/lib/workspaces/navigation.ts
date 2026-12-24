import type { WorkspaceRole } from "@/lib/api/http";

const manager = {
  "/": "Overview",
  "/leaderboard": "Leaderboard",
  "/creative-library": "Creative Library",
  "/editors": "Editors",
  "/assign": "Assign",
  "/submissions": "Submissions",
  "/team": "Products & Team",
  "/settings": "Data & Settings",
};
const editor = {
  "/my-performance": "My Performance",
  "/leaderboard": "Leaderboard",
  "/creative-library": "Creative Library",
  "/submissions": "My Submissions",
};

export type WorkspacePath = keyof typeof manager | keyof typeof editor;

export type NavigationGroup = {
  id: string;
  title: string;
  items: readonly { path: WorkspacePath; label: string }[];
};

const managerGroups: readonly NavigationGroup[] = [
  {
    id: "analytics",
    title: "Analytics",
    items: [
      { path: "/", label: manager["/"] },
      { path: "/leaderboard", label: manager["/leaderboard"] },
      { path: "/creative-library", label: manager["/creative-library"] },
    ],
  },
  {
    id: "operations",
    title: "Workspace",
    items: [
      { path: "/submissions", label: manager["/submissions"] },
      { path: "/assign", label: manager["/assign"] },
      { path: "/editors", label: manager["/editors"] },
      { path: "/team", label: manager["/team"] },
      { path: "/settings", label: manager["/settings"] },
    ],
  },
];

const editorGroups: readonly NavigationGroup[] = [
  {
    id: "portal",
    title: "Workspace",
    items: [
      { path: "/my-performance", label: editor["/my-performance"] },
      { path: "/leaderboard", label: editor["/leaderboard"] },
      { path: "/creative-library", label: editor["/creative-library"] },
      { path: "/submissions", label: editor["/submissions"] },
    ],
  },
];

export function navigation(
  role: WorkspaceRole,
): Partial<Record<WorkspacePath, string>> {
  return role === "editor" ? editor : manager;
}

export function navigationGroups(role: WorkspaceRole): readonly NavigationGroup[] {
  return role === "editor" ? editorGroups : managerGroups;
}

export function destination(role: WorkspaceRole, path: WorkspacePath) {
  return navigation(role)[path]
    ? path
    : role === "editor"
      ? "/my-performance"
      : "/";
}

export function activeTitle(role: WorkspaceRole, pathname: string): string {
  const nav = navigation(role);
  for (const [path, label] of Object.entries(nav)) {
    if (path === pathname && label) return label;
  }
  if (role !== "editor" && pathname.startsWith("/editors/")) {
    return "Editor performance";
  }
  return role === "editor" ? "My Performance" : "Overview";
}

export function syncLabel(syncedAt: string | null, now: number) {
  if (!syncedAt || !Number.isFinite(Date.parse(syncedAt))) return null;
  const minutes = Math.max(0, Math.floor((now - Date.parse(syncedAt)) / 60000));
  return minutes === 0
    ? "Last synced just now"
    : "Last synced " + minutes + "m ago";
}

export function workspaceRoleLabel(
  role: string,
  options?: { distinguishPrimary?: boolean },
): string {
  switch (role) {
    case "owner":
      return options?.distinguishPrimary ? "Primary Admin" : "Admin";
    case "admin":
      return "Admin";
    case "editor":
      return "Editor";
    default:
      return role;
  }
}

export function editorLevelLabel(level: string): string {
  if (level === "intern") return "Intern";
  if (level === "editor") return "Editor";
  return level;
}
