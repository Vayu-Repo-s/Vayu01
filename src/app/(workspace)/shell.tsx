"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  Boxes,
  ChartNoAxesCombined,
  ChevronsUpDown,
  ClipboardList,
  Compass,
  Film,
  Link2,
  LogOut,
  MessageSquare,
  Plus,
  Settings,
  Trophy,
  UserRound,
  Users,
} from "lucide-react";
import { HomeIcon } from "@/components/analytics-dashboard/icons";
import { Avatar } from "@/components/analytics-dashboard/ui";
import {
  DashboardMenu,
  DashboardMenuContent,
  DashboardMenuItem,
  DashboardMenuLabel,
  DashboardMenuSeparator,
  DashboardMenuTrigger,
  DashboardShell,
  type DashboardShellNavSection,
} from "@/components/block/dashboard-shell";
import { trackEvent } from "@/instrumentation-client";
import type { WorkspaceRole } from "@/lib/api/http";
import { scheduleCancellable } from "@/lib/request-lifecycle";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";
import {
  activeTitle,
  editorLevelLabel,
  navigationGroups,
  syncLabel,
  workspaceRoleLabel,
  type WorkspacePath,
} from "@/lib/workspaces/navigation";
import { WorkspaceBillingProvider, WorkspaceBillingNotice, WorkspaceUpgrade } from "./_billing/view";
import { workspaceCache } from "./_cache/swr-cache";
import { FeedbackDialog } from "./_feedback/feedback-dialog";
import { WalkthroughBanner } from "./_walkthrough/walkthrough-banner";
import {
  fetchWalkthrough,
  firstIncompleteStep,
  patchWalkthrough,
  toggleWalkthroughStep,
  walkthroughErrorMessage,
  type Walkthrough,
  type WalkthroughStep,
} from "./_walkthrough/walkthrough.model";
import {
  broadcastWorkspaceChange,
  clearAutoReloadGuard,
  createSelectionVerifier,
  nextNavVerificationStatus,
  PENDING_NAV_DEADLINE_MS,
  subscribeWorkspaceChange,
  workspaceVerificationGate,
  type NavVerificationStatus,
  type SelectionVerificationOutcome,
} from "./workspace-guard.model";
import { WorkspaceSwitcher } from "./workspace-switcher";
import { type WorkspaceSwitcherItem } from "./workspace-switcher.model";

export type SidebarRosterEditor = {
  id: number;
  displayName: string;
  level: "editor" | "intern";
  avatarUrl: string | null;
};

export type SignedInProfile = {
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
};

const SIDEBAR_WIDTH_KEY = "vayu:sidebar-width";
const SIDEBAR_COLLAPSED_KEY = "vayu:sidebar-collapsed";

function OverviewNavIcon({ className }: { className?: string }) {
  return <HomeIcon size={16} strokeWidth={1.85} className={className} />;
}

const navIcons: Record<WorkspacePath, typeof Users | typeof OverviewNavIcon> = {
  "/": OverviewNavIcon,
  "/leaderboard": Trophy,
  "/creative-library": Film,
  "/editors": Users,
  "/assign": Link2,
  "/submissions": ClipboardList,
  "/team": Boxes,
  "/settings": Settings,
  "/my-performance": ChartNoAxesCombined,
};

function isWorkspacePath(value: string): value is WorkspacePath {
  return Object.hasOwn(navIcons, value);
}

const storageListeners = new Set<() => void>();

function subscribeSidebarPrefs(listener: () => void): () => void {
  storageListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    storageListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function writeSidebarPref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures in restricted browsing contexts.
  }
  for (const listener of storageListeners) listener();
}

function readSavedSidebarWidth(): number {
  try {
    const saved = Number(window.localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= 204 && saved <= 340) return Math.round(saved);
  } catch {
    // Fall back to default width.
  }
  return 248;
}

function readSavedSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function SidebarLinks({ links }: { links: [string, string][] }) {
  const path = usePathname();
  return (
    <nav aria-label="Workspace" className="flex flex-wrap gap-1 md:flex-col">
      {links.map(([href, label]) => {
        const Icon = isWorkspacePath(href) ? navIcons[href] : OverviewNavIcon;
        return (
          <Link
            key={href}
            href={href}
            aria-current={path === href ? "page" : undefined}
            className={cn(
              "flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium hover:bg-accent",
              path === href && "bg-sidebar-accent text-sidebar-primary",
            )}
          >
            <Icon className="size-4" aria-hidden />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

export function walkthroughToggleEvents({
  newlyDone,
  completedNow,
}: {
  newlyDone: boolean;
  completedNow: boolean;
}): ("walkthrough_step_completed" | "walkthrough_completed")[] {
  const events: ("walkthrough_step_completed" | "walkthrough_completed")[] = [];
  if (newlyDone) events.push("walkthrough_step_completed");
  if (completedNow) events.push("walkthrough_completed");
  return events;
}

export function shouldShowHiddenWalkthroughError({
  walkthrough,
  error,
}: {
  walkthrough: Walkthrough | null;
  error: string | null;
}): boolean {
  return error !== null && (!walkthrough || walkthrough.status !== "active");
}

export function WorkspaceShell({
  workspaceId,
  workspaceName,
  role,
  userId,
  workspaces,
  profile,
  roster,
  syncedAt,
  leaderboardPeriod,
  children,
}: {
  workspaceId: number;
  workspaceName: string;
  role: WorkspaceRole;
  userId?: string;
  workspaces?: readonly WorkspaceSwitcherItem[];
  profile: SignedInProfile;
  roster: readonly SidebarRosterEditor[];
  syncedAt: string | null;
  /** Shown beside the live status on /leaderboard only. */
  leaderboardPeriod: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname() || (role === "editor" ? "/my-performance" : "/");
  const canManage = role === "owner" || role === "admin";
  const cacheUserId = userId ?? profile.email ?? "signed-in";
  if (typeof window !== "undefined") {
    workspaceCache.setActiveScope({ userId: cacheUserId, workspaceId, role });
  }
  const signOutFormRef = useRef<HTMLFormElement>(null);
  const trackedWorkspaceRef = useRef<number | null>(null);
  const walkthroughBusyRef = useRef(false);
  const pendingWalkthroughScrollRef = useRef(false);
  const walkthroughAlertRef = useRef<HTMLDivElement>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [walkthroughState, setWalkthroughState] = useState<{
    workspaceId: number;
    data: Walkthrough;
  } | null>(null);
  const [walkthroughBusy, setWalkthroughBusy] = useState(false);
  const [walkthroughError, setWalkthroughError] = useState<string | null>(null);
  const [staleReloadTarget, setStaleReloadTarget] = useState<string | null>(null);
  const [mismatchNavigating, setMismatchNavigating] = useState(false);
  const [navState, setNavState] = useState<{
    path: string;
    status: NavVerificationStatus;
  }>({
    path: pathname,
    status: "verified",
  });
  if (navState.path !== pathname) {
    setNavState({ path: pathname, status: "pending" });
  }

  const verifier = useMemo(
    () =>
      createSelectionVerifier({
        renderedWorkspaceId: workspaceId,
        renderedRole: role,
      }),
    [workspaceId, role],
  );

  const applySelectionOutcome = useCallback(
    (outcome: SelectionVerificationOutcome): boolean => {
      if (outcome.kind === "ignored") return false;
      if (outcome.kind === "unverified") {
        workspaceVerificationGate.markBlocked();
        setNavState((prev) => {
          const next = nextNavVerificationStatus(prev.status, outcome);
          return next === prev.status ? prev : { path: prev.path, status: next };
        });
        return false;
      }
      if (outcome.kind === "navigate") {
        workspaceCache.clearAll();
        workspaceVerificationGate.markBlocked();
        setMismatchNavigating(true);
        if (outcome.mode === "replace") {
          window.location.replace(outcome.destination);
        } else {
          window.location.assign(outcome.destination);
        }
        return false;
      }
      if (outcome.kind === "reload_blocked") {
        workspaceCache.clearAll();
        workspaceVerificationGate.markBlocked();
        setStaleReloadTarget(outcome.destination);
        return false;
      }
      workspaceVerificationGate.markVerified();
      setStaleReloadTarget(null);
      setMismatchNavigating(false);
      setNavState((prev) => {
        const next = nextNavVerificationStatus(prev.status, outcome);
        return next === prev.status ? prev : { path: prev.path, status: next };
      });
      return true;
    },
    [],
  );

  const verifySelection = useCallback(
    async ({ force = false }: { force?: boolean } = {}): Promise<boolean> => {
      const outcome = await verifier.verify({ force });
      return applySelectionOutcome(outcome);
    },
    [verifier, applySelectionOutcome],
  );

  const verifyBeforeRealtimeRefresh = useCallback(
    () => verifySelection({ force: true }),
    [verifySelection],
  );

  const retryNavigationVerification = useCallback(() => {
    setNavState({ path: pathname, status: "pending" });
  }, [pathname]);

  useEffect(() => {
    if (navState.status !== "pending") return;
    let active = true;
    let resolveGate!: (ok: boolean) => void;
    const gatePromise = new Promise<boolean>((resolve) => {
      resolveGate = resolve;
    });
    workspaceVerificationGate.markPending(gatePromise);

    const deadlineTimer = window.setTimeout(() => {
      if (!active) return;
      verifier.abort();
      resolveGate(false);
      setNavState((prev) =>
        prev.status === "pending" ? { path: prev.path, status: "unverified" } : prev,
      );
    }, PENDING_NAV_DEADLINE_MS);
    void verifier.verify({ force: true }).then((outcome) => {
      if (!active) {
        resolveGate(false);
        return;
      }
      if (outcome.kind !== "ignored") {
        window.clearTimeout(deadlineTimer);
      }
      const ok = applySelectionOutcome(outcome);
      resolveGate(ok);
    });
    return () => {
      active = false;
      window.clearTimeout(deadlineTimer);
      resolveGate(false);
    };
  }, [pathname, navState.status, verifier, applySelectionOutcome]);

  useEffect(() => {
    const handleFocus = () => {
      void verifySelection();
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      void verifySelection({ force: event.persisted });
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void verifySelection();
      }
    };
    const unsubscribeSync = subscribeWorkspaceChange((event) => {
      if (event.kind === "signed_out" || event.kind === "workspace_removed") {
        if (event.kind === "workspace_removed" && event.workspaceId !== workspaceId) return;
        workspaceCache.clearAll();
        workspaceVerificationGate.markBlocked();
        setMismatchNavigating(true);
        window.location.replace(event.kind === "signed_out" ? "/login" : "/onboarding");
        return;
      }
      if (event.destination === "/onboarding" || event.workspaceId !== workspaceId || event.role !== role) {
        workspaceCache.clearAll();
        workspaceVerificationGate.markBlocked();
        setMismatchNavigating(true);
        void verifySelection({ force: true });
      }
    });
    window.addEventListener("focus", handleFocus);
    window.addEventListener("pageshow", handlePageShow);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      unsubscribeSync();
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("pageshow", handlePageShow);
      document.removeEventListener("visibilitychange", handleVisibility);
      verifier.abort();
    };
  }, [workspaceId, role, verifier, verifySelection]);
  const sidebarWidth = useSyncExternalStore(
    subscribeSidebarPrefs,
    readSavedSidebarWidth,
    () => 248,
  );
  const collapsed = useSyncExternalStore(
    subscribeSidebarPrefs,
    readSavedSidebarCollapsed,
    () => false,
  );

  const sections = useMemo<DashboardShellNavSection[]>(
    () =>
      navigationGroups(role).map((group) => ({
        id: group.id,
        title: group.title,
        items: group.items.map((item) => ({
          id: item.path,
          label: item.label,
          href: item.path,
          icon: navIcons[item.path],
        })),
      })),
    [role],
  );

  // Highlight active primary nav item; clicking a specific editor row highlights that editor row instead.
  const activeNavId = sections
    .flatMap((section) => section.items)
    .some((item) => item.id === pathname)
    ? pathname
    : "";

  const pageTitle = activeTitle(role, pathname);
  const isOverview = canManage && pathname === "/";
  const isLeaderboard = pathname === "/leaderboard";
  const walkthrough = walkthroughState?.workspaceId === workspaceId ? walkthroughState.data : null;

  useEffect(() => {
    if (trackedWorkspaceRef.current === workspaceId) return;
    trackedWorkspaceRef.current = workspaceId;
    trackEvent({ event: "workspace_viewed", role, route: pathname, source: "page" });
  }, [workspaceId, role, pathname]);

  useEffect(() => {
    pendingWalkthroughScrollRef.current = false;
    return scheduleCancellable((signal) => fetchWalkthrough(workspaceId, signal), {
      onSuccess: (next) => {
        setWalkthroughState({ workspaceId, data: next });
        setWalkthroughError(null);
      },
      onError: () => {
        // Walkthrough is non-blocking; leave hidden if it fails to load.
      },
    });
  }, [workspaceId]);

  useEffect(() => {
    if (!pendingWalkthroughScrollRef.current) return;
    if (walkthrough?.status === "active") {
      pendingWalkthroughScrollRef.current = false;
      const frame = window.requestAnimationFrame(() => {
        document.getElementById("workspace-walkthrough")?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (walkthroughError) {
      pendingWalkthroughScrollRef.current = false;
      const frame = window.requestAnimationFrame(() => {
        walkthroughAlertRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [walkthrough?.status, walkthroughError]);

  const applyWalkthroughPatch = useCallback(
    async (
      patch: Parameters<typeof patchWalkthrough>[0]["patch"],
      onSuccess?: (saved: Walkthrough) => void,
    ) => {
      if (walkthroughBusyRef.current) return;
      walkthroughBusyRef.current = true;
      setWalkthroughBusy(true);
      setWalkthroughError(null);
      try {
        const saved = await patchWalkthrough({ workspaceId, role, patch });
        setWalkthroughState({ workspaceId, data: saved });
        onSuccess?.(saved);
      } catch (err) {
        setWalkthroughError(walkthroughErrorMessage(err));
      } finally {
        walkthroughBusyRef.current = false;
        setWalkthroughBusy(false);
      }
    },
    [workspaceId, role],
  );

  const handleToggleWalkthroughStep = useCallback(
    (step: WalkthroughStep) => {
      if (!walkthrough) return;
      const { patch, completedNow, newlyDone } = toggleWalkthroughStep(walkthrough, step);
      void applyWalkthroughPatch(patch, () => {
        for (const eventName of walkthroughToggleEvents({ newlyDone, completedNow })) {
          if (eventName === "walkthrough_step_completed") {
            trackEvent({ event: "walkthrough_step_completed", role, route: pathname, step });
          } else {
            trackEvent({ event: "walkthrough_completed", role, route: pathname });
          }
        }
      });
    },
    [walkthrough, applyWalkthroughPatch, role, pathname],
  );

  const handleDismissWalkthrough = useCallback(() => {
    if (!walkthrough) return;
    const currentStep = firstIncompleteStep(walkthrough);
    void applyWalkthroughPatch({ status: "dismissed" }, () => {
      trackEvent({
        event: "walkthrough_dismissed",
        role,
        route: pathname,
        ...(currentStep ? { step: currentStep } : {}),
      });
    });
  }, [walkthrough, applyWalkthroughPatch, role, pathname]);

  const handleRestartWalkthrough = useCallback(() => {
    void applyWalkthroughPatch({ status: "active", completed_steps: [] });
  }, [applyWalkthroughPatch]);

  const handleOpenWalkthrough = useCallback(() => {
    if (walkthrough?.status === "active") {
      window.requestAnimationFrame(() => {
        document.getElementById("workspace-walkthrough")?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      });
      return;
    }
    pendingWalkthroughScrollRef.current = true;
    void applyWalkthroughPatch({ status: "active" });
  }, [walkthrough, applyWalkthroughPatch]);

  return (
    <div className="h-dvh w-full overflow-hidden">
      <WorkspaceBillingProvider key={`${workspaceId}-${role}`} workspaceId={workspaceId} role={role}>
      <DashboardShell
        brand={{ name: workspaceName }}
        sidebarHeader={({ closeDrawer }) => (
          <WorkspaceSwitcher
            workspaceId={workspaceId}
            workspaceName={workspaceName}
            role={role}
            initialWorkspaces={workspaces ?? [{ id: workspaceId, name: workspaceName, role }]}
            onNavigate={closeDrawer}
          />
        )}
        navigation={sections}
        navigationLabel="Workspace"
        activeItemId={activeNavId}
        linkComponent={Link}
        title={pageTitle}
        headingLevel={2}
        sidebarWidth={sidebarWidth}
        defaultSidebarWidth={248}
        minSidebarWidth={204}
        maxSidebarWidth={340}
        onSidebarWidthChange={(next) => {
          writeSidebarPref(SIDEBAR_WIDTH_KEY, String(next));
        }}
        collapsed={collapsed}
        onCollapsedChange={(next) => {
          writeSidebarPref(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
        }}
        headerDivider={!isLeaderboard}
        headerActions={
          <>
            {isLeaderboard && leaderboardPeriod}
            {!staleReloadTarget && <WorkspaceUpgrade key={pathname} />}
            <SyncStatus
              key={workspaceId}
              id={workspaceId}
              syncedAt={syncedAt}
              onBeforeRefresh={verifyBeforeRealtimeRefresh}
            />
          </>
        }
        sidebarAddon={
          canManage
            ? ({ closeDrawer }) => (
                <div className="flex flex-col gap-1.5 p-3">
                  <div className="flex items-center justify-between gap-2 py-0.5">
                    <span className="flex items-center gap-1.5 text-xs font-medium uppercase leading-none tracking-[1px] text-(--obsidian-dashboard-shell-text-subtle)">
                      Video editors
                      {roster.length > 0 && (
                        <span className="rounded-[5px] bg-(--obsidian-dashboard-shell-muted) px-1.5 py-0.5 text-[10.5px] font-medium normal-case tracking-normal tabular-nums text-(--obsidian-dashboard-shell-text-muted)">
                          {roster.length}
                        </span>
                      )}
                    </span>
                    <Link
                      href="/editors"
                      onClick={closeDrawer}
                      aria-label="Add editor"
                      title="Add editor"
                      className="inline-grid size-6 shrink-0 place-items-center rounded-md bg-(--obsidian-dashboard-shell-control) text-(--obsidian-dashboard-shell-foreground) shadow-(--obsidian-dashboard-shell-control-shadow) outline-none transition-colors duration-150 hover:bg-(--obsidian-dashboard-shell-muted) focus-visible:ring-2 focus-visible:ring-(--obsidian-dashboard-shell-ring)"
                    >
                      <Plus aria-hidden className="size-3.5" />
                    </Link>
                  </div>
                  {roster.length === 0 ? (
                    <Link
                      href="/editors"
                      onClick={closeDrawer}
                      className="rounded-lg px-2 py-2 text-xs text-(--obsidian-dashboard-shell-text-subtle) transition-colors hover:bg-(--obsidian-dashboard-shell-hover) hover:text-(--obsidian-dashboard-shell-foreground)"
                    >
                      No active editors yet · Add editor →
                    </Link>
                  ) : (
                    <ul aria-label="Active video editors" className="flex flex-col gap-0.5">
                      {roster.map((editor) => {
                        const href = "/editors/" + editor.id;
                        const active = pathname === href;
                        return (
                          <li key={editor.id}>
                            <Link
                              href={href}
                              onClick={closeDrawer}
                              aria-current={active ? "page" : undefined}
                              className={cn(
                                "group flex items-center gap-2.5 rounded-xl px-2 py-1.5 text-left outline-none transition-colors duration-150 hover:bg-(--obsidian-dashboard-shell-hover) focus-visible:ring-2 focus-visible:ring-(--obsidian-dashboard-shell-ring)",
                                active &&
                                  "bg-(--obsidian-dashboard-shell-active-pill) shadow-(--obsidian-dashboard-shell-control-shadow)",
                              )}
                            >
                              <Avatar src={editor.avatarUrl} name={editor.displayName} size={32} />
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span
                                  className="truncate text-[13.5px] font-medium leading-tight text-(--obsidian-dashboard-shell-foreground)"
                                  title={editor.displayName}
                                >
                                  {editor.displayName}
                                </span>
                                <span className="truncate text-xs leading-tight text-(--obsidian-dashboard-shell-text-subtle)">
                                  {editorLevelLabel(editor.level)}
                                </span>
                              </span>
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )
            : undefined
        }
        sidebarFooter={({ closeDrawer }) => (
          <div className="flex flex-col gap-2">
            <div className="grid grid-cols-2 gap-1">
              <button
                type="button"
                onClick={() => {
                  closeDrawer();
                  setFeedbackOpen(true);
                }}
                className="flex min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-(--obsidian-dashboard-shell-text-muted) outline-none transition-colors hover:bg-(--obsidian-dashboard-shell-hover) hover:text-(--obsidian-dashboard-shell-foreground) focus-visible:ring-2 focus-visible:ring-(--obsidian-dashboard-shell-ring)"
              >
                <MessageSquare aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">Feedback</span>
              </button>
              <button
                type="button"
                disabled={walkthroughBusy}
                onClick={() => {
                  closeDrawer();
                  handleOpenWalkthrough();
                }}
                className="flex min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-(--obsidian-dashboard-shell-text-muted) outline-none transition-colors hover:bg-(--obsidian-dashboard-shell-hover) hover:text-(--obsidian-dashboard-shell-foreground) focus-visible:ring-2 focus-visible:ring-(--obsidian-dashboard-shell-ring) disabled:opacity-50"
              >
                <Compass aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">Walkthrough</span>
              </button>
            </div>
            <form ref={signOutFormRef} action="/auth/signout" method="post" className="hidden" />
            <DashboardMenu>
              <DashboardMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={"Account menu for " + profile.displayName}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 text-left outline-none transition-colors duration-150 hover:bg-(--obsidian-dashboard-shell-hover) focus-visible:ring-2 focus-visible:ring-(--obsidian-dashboard-shell-ring) data-[state=open]:bg-(--obsidian-dashboard-shell-hover)"
                >
                  <Avatar src={profile.avatarUrl} name={profile.displayName} size={36} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[13.5px] font-semibold leading-tight text-(--obsidian-dashboard-shell-foreground)">
                      {profile.displayName}
                    </span>
                    <span className="truncate text-xs leading-tight text-(--obsidian-dashboard-shell-text-subtle)">
                      {workspaceRoleLabel(role)} · {workspaceName}
                    </span>
                  </span>
                  <ChevronsUpDown
                    aria-hidden
                    className="size-3.5 shrink-0 text-(--obsidian-dashboard-shell-text-subtle)"
                  />
                </button>
              </DashboardMenuTrigger>
              <DashboardMenuContent side="top" align="start" className="w-56">
                <DashboardMenuLabel className="normal-case tracking-normal">
                  <span className="block truncate text-xs font-semibold text-(--obsidian-dashboard-shell-foreground)">
                    {profile.displayName}
                  </span>
                  {profile.email && (
                    <span className="mt-0.5 block truncate text-[11px] font-normal text-(--obsidian-dashboard-shell-text-subtle)">
                      {profile.email}
                    </span>
                  )}
                  <span className="mt-1 inline-block rounded bg-(--obsidian-dashboard-shell-muted) px-1.5 py-0.5 text-[10px] font-medium text-(--obsidian-dashboard-shell-text-muted)">
                    {workspaceRoleLabel(role)} · {workspaceName}
                  </span>
                </DashboardMenuLabel>
                <DashboardMenuSeparator />
                {canManage ? (
                  <>
                    <DashboardMenuItem asChild>
                      <Link href="/settings">
                        <Settings aria-hidden />
                        Data &amp; Settings
                      </Link>
                    </DashboardMenuItem>
                    <DashboardMenuItem asChild>
                      <Link href="/team">
                        <Boxes aria-hidden />
                        Products &amp; Team
                      </Link>
                    </DashboardMenuItem>
                  </>
                ) : (
                  <>
                    <DashboardMenuItem asChild>
                      <Link href="/my-performance">
                        <ChartNoAxesCombined aria-hidden />
                        My Performance
                      </Link>
                    </DashboardMenuItem>
                    <DashboardMenuItem asChild>
                      <Link href="/submissions">
                        <ClipboardList aria-hidden />
                        My Submissions
                      </Link>
                    </DashboardMenuItem>
                  </>
                )}
                <DashboardMenuSeparator />
                <DashboardMenuItem asChild>
                  <Link href="/account"><UserRound aria-hidden />Account</Link>
                </DashboardMenuItem>
                <DashboardMenuItem
                  onSelect={(event) => {
                    event.preventDefault();
                    workspaceCache.clearAll();
                    workspaceVerificationGate.markBlocked();
                    broadcastWorkspaceChange({ kind: "signed_out" });
                    signOutFormRef.current?.requestSubmit();
                  }}
                  className="text-(--obsidian-dashboard-shell-danger) data-[highlighted]:text-(--obsidian-dashboard-shell-danger)"
                >
                  <LogOut aria-hidden />
                  Sign out
                </DashboardMenuItem>
              </DashboardMenuContent>
            </DashboardMenu>
          </div>
        )}
      >
        <main className={cn("min-h-full", !isOverview && "p-5 md:p-8")}>
          {staleReloadTarget ? (
            <div
              role="alert"
              className="mx-auto my-8 flex max-w-lg flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm"
            >
              <span>Your active workspace or role changed in another tab.</span>
              <button
                type="button"
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
                onClick={() => {
                  clearAutoReloadGuard();
                  window.location.assign(staleReloadTarget);
                }}
              >
                Reload workspace
              </button>
            </div>
          ) : mismatchNavigating ? (
            <p role="status" className="p-6 text-sm text-muted-foreground">
              Switching workspace…
            </p>
          ) : navState.status === "unverified" ? (
            <div
              role="alert"
              className="mx-auto my-8 flex max-w-lg flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm"
            >
              <span>Could not verify your active workspace. Retry to continue.</span>
              <button
                type="button"
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
                onClick={retryNavigationVerification}
              >
                Retry
              </button>
            </div>
          ) : (
            <>
              <Suspense fallback={null}>
                <WorkspaceBillingNotice className={isOverview ? "mx-5 mt-5 md:mx-8 md:mt-6" : "mb-6"} />
              </Suspense>
              {shouldShowHiddenWalkthroughError({ walkthrough, error: walkthroughError }) && (
                <div
                  ref={walkthroughAlertRef}
                  role="alert"
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive",
                    isOverview ? "mx-5 mt-5 md:mx-8 md:mt-6" : "mb-6",
                  )}
                >
                  <span>{walkthroughError}</span>
                  <button
                    type="button"
                    onClick={() => setWalkthroughError(null)}
                    className="shrink-0 cursor-pointer rounded-md px-2 py-1 font-medium underline underline-offset-2 outline-none hover:bg-destructive/10 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Dismiss
                  </button>
                </div>
              )}
              {walkthrough && walkthrough.status === "active" && (
                <div className={isOverview ? "px-5 pt-5 md:px-8 md:pt-6" : "mb-6"}>
                  <WalkthroughBanner
                    walkthrough={walkthrough}
                    busy={walkthroughBusy}
                    error={walkthroughError}
                    onToggleStep={handleToggleWalkthroughStep}
                    onDismiss={handleDismissWalkthrough}
                    onRestart={handleRestartWalkthrough}
                  />
                </div>
              )}
              {children}
            </>
          )}
        </main>
      </DashboardShell>
      </WorkspaceBillingProvider>
      <FeedbackDialog
        open={feedbackOpen}
        onOpenChange={setFeedbackOpen}
        workspaceId={workspaceId}
        role={role}
        route={pathname}
      />
    </div>
  );
}

export const metricsUpdatedEvent = "vayu:metrics-updated";

export function SyncStatus({
  id,
  syncedAt,
  onBeforeRefresh,
}: {
  id: number;
  syncedAt: string | null;
  onBeforeRefresh?: () => Promise<boolean>;
}) {
  const router = useRouter();
  const [status, setStatus] = useState("Connecting…");
  const [now, setNow] = useState<number | null>(null);
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    const client = createClient();
    let active = true;
    let channel: ReturnType<typeof client.channel> | undefined;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 60000);
    async function subscribe() {
      await client.realtime.setAuth();
      if (!active) return;
      channel = client.channel("workspace:" + id, {
        config: { private: true },
      });
      channel
        .on("broadcast", { event: "metrics_updated" }, ({ payload }) => {
          if (!active) return;
          if (
            typeof payload?.synced_at === "string" &&
            Number.isFinite(Date.parse(payload.synced_at))
          )
            setLatest(payload.synced_at);
          tick();
          const dispatchAndRefresh = () => {
            if (!active) return;
            workspaceCache.invalidateWorkspace(id);
            window.dispatchEvent(
              new CustomEvent(metricsUpdatedEvent, {
                detail: { workspaceId: id },
              }),
            );
            router.refresh();
          };
          if (onBeforeRefresh) {
            void onBeforeRefresh().then((ok) => {
              if (ok) dispatchAndRefresh();
            });
          } else {
            dispatchAndRefresh();
          }
        })
        .subscribe((state) => {
          if (active)
            setStatus(state === "SUBSCRIBED" ? "Live" : "Updates paused");
        });
    }
    void subscribe().catch(() => {
      if (active) setStatus("Updates paused");
    });
    return () => {
      active = false;
      clearInterval(timer);
      if (channel) void client.removeChannel(channel);
    };
  }, [id, router, onBeforeRefresh]);
  const last =
    latest && (!syncedAt || Date.parse(latest) > Date.parse(syncedAt))
      ? latest
      : syncedAt;
  const label = now && syncLabel(last, now);
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2.5 text-xs text-(--obsidian-dashboard-shell-text-subtle)"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-(--obsidian-dashboard-shell-text-muted)">
        <span
          className={cn(
            "size-2 rounded-full",
            status === "Live" ? "bg-[#16a34a]" : "bg-(--obsidian-dashboard-shell-text-subtle)",
          )}
        />
        {status}
      </span>
      {label && <span className="hidden sm:inline">{label}</span>}
    </div>
  );
}
