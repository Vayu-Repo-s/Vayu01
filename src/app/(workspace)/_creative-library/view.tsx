"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Columns3,
  Film,
  Search,
  Plus,
  Tags,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { trackEvent } from "@/instrumentation-client";
import type { WorkspaceRole } from "@/lib/api/http";
import { scheduleCancellable } from "@/lib/request-lifecycle";
import { cn } from "@/lib/utils";
import type { LibraryCellValue } from "@/lib/validation/creative-library";
import { StreamedCacheSeeder } from "../_cache/stream-seeder";
import { workspaceCache } from "../_cache/swr-cache";
import { updatedWorkspaceId } from "../_manage/model";
import { NativeSelect } from "../_manage/native-select";
import { metricsUpdatedEvent } from "../shell";
import { clearAutoReloadGuard, createSelectionVerifier } from "../workspace-guard.model";
import {
  addStarterTagGroups,
  fetchCreativeLibrary,
  getCachedCreativeLibrary,
  getCachedCreativeLibraryEntry,
  LibraryApiError,
  saveLibraryCell,
  seedCreativeLibrary,
  toggleAdTag,
} from "./api";
import { LibraryTable } from "./library-table";
import { ManageColumnsDialog } from "./manage-columns-dialog";
import { ManageTagsDialog } from "./manage-tags-dialog";
import {
  buildLibraryQueryString,
  customRangeError,
  defaultLibraryFilters,
  isManagerLibraryRole,
  LIBRARY_PRESETS,
  MAX_SEARCH_LENGTH,
  paginationBounds,
  PRESET_LABELS,
  pruneDeletedTagIds,
  sortByPosition,
  tagBadgeColors,
  toggleTagFilter,
  updateCellMap,
  type LibraryFilterState,
  type LibraryRangeMode,
  type LibraryResponse,
} from "./model";

export function CreativeLibraryView({
  workspaceId,
  base,
  role,
  today,
  initialLibraryPromise,
}: {
  workspaceId: number;
  base: string;
  role: WorkspaceRole;
  today: string;
  initialLibraryPromise?: Promise<LibraryResponse | null> | null;
}) {
  const [filters, setFilters] = useState<LibraryFilterState>(() => defaultLibraryFilters(today));
  const [searchInput, setSearchInput] = useState("");
  const [customOpen, setCustomOpen] = useState(false);
  const [customFrom, setCustomFrom] = useState(() => defaultLibraryFilters(today).from);
  const [customTo, setCustomTo] = useState(today);
  const [customError, setCustomError] = useState<string | null>(null);

  const [data, setData] = useState<LibraryResponse | null>(() =>
    getCachedCreativeLibrary({ base, filters, expectedRole: role }),
  );
  const [loading, setLoading] = useState(() =>
    getCachedCreativeLibrary({ base, filters, expectedRole: role }) === null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [blockedTarget, setBlockedTarget] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ kind: "status" | "error"; text: string } | null>(null);
  const [starterBusy, setStarterBusy] = useState(false);

  const pathname = usePathname();
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(false);
  const trackedLibraryRef = useRef<number | null>(null);
  const reloadSeq = useRef(0);
  const filtersRef = useRef(filters);
  const hasLoadedRef = useRef(data !== null);
  const reloadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);

  useEffect(() => {
    if (trackedLibraryRef.current === workspaceId) return;
    trackedLibraryRef.current = workspaceId;
    trackEvent({ event: "creative_library_viewed", role, route: pathname, source: "page" });
  }, [workspaceId, role, pathname]);

  const trackFilterChange = useCallback(
    (next: Pick<LibraryFilterState, "editorId" | "tagOptionIds" | "mode" | "search">) => {
      trackEvent({
        event: "creative_library_filtered",
        role,
        route: pathname,
        has_filters: next.editorId !== null || next.tagOptionIds.length > 0 || next.mode !== "30d",
        has_search: next.search.length > 0,
      });
    },
    [role, pathname],
  );

  const verifier = useMemo(
    () =>
      createSelectionVerifier({
        renderedWorkspaceId: workspaceId,
        renderedRole: role,
      }),
    [workspaceId, role],
  );

  // Strict double check: both server-rendered role and API payload role must be owner/admin.
  const isManager =
    isManagerLibraryRole(role) &&
    (data === null ? true : isManagerLibraryRole(data.role));

  const verifyWorkspaceSwitch = useCallback(async () => {
    const outcome = await verifier.verify({ force: true });
    if (outcome.kind === "navigate") {
      if (outcome.mode === "replace") {
        window.location.replace(outcome.destination);
      } else {
        window.location.assign(outcome.destination);
      }
      return false;
    }
    if (outcome.kind === "reload_blocked") {
      setData(null);
      setBlockedTarget(outcome.destination);
      return false;
    }
    if (outcome.kind === "unverified") {
      setData(null);
      setLoadError("Could not verify your active workspace. Retry to continue.");
      return false;
    }
    return outcome.kind === "ok";
  }, [verifier]);

  const handlePossibleAuthError = useCallback(
    (err: unknown) => {
      if (!(err instanceof LibraryApiError)) return;
      if (err.status === 401) {
        setData(null);
        window.location.replace("/login");
        return;
      }
      if (err.reason === "role_mismatch" || err.reason === "workspace_not_found") {
        setData(null);
        void verifyWorkspaceSwitch();
      }
    },
    [verifyWorkspaceSwitch],
  );

  // Debounce search input updates into the active query filters.
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === filters.search) return;
    const timer = window.setTimeout(() => {
      const next = { ...filtersRef.current, search: trimmed, offset: 0 };
      trackFilterChange(next);
      setFilters((current) =>
        current.search === trimmed ? current : { ...current, search: trimmed, offset: 0 },
      );
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput, filters.search, trackFilterChange]);

  const applyLoadedLibrary = useCallback((next: LibraryResponse) => {
    hasLoadedRef.current = true;
    setData(next);
    setLoadError(null);
    setBlockedTarget(null);
    setLoading(false);
    setFilters((current) => {
      const pruned = pruneDeletedTagIds(current.tagOptionIds, next.tagGroups);
      if (pruned.length === current.tagOptionIds.length) return current;
      return { ...current, tagOptionIds: pruned, offset: 0 };
    });
  }, []);

  const handleStreamedLibrary = useCallback(
    (library: LibraryResponse) => {
      const initialFilters = defaultLibraryFilters(today);
      seedCreativeLibrary({
        base,
        filters: initialFilters,
        expectedRole: role,
        data: library,
        ifAbsent: true,
      });
      if (
        !hasLoadedRef.current &&
        buildLibraryQueryString(filtersRef.current) === buildLibraryQueryString(initialFilters)
      ) {
        applyLoadedLibrary(library);
      }
    },
    [base, role, today, applyLoadedLibrary],
  );

  const reloadLibrary = useCallback(async (): Promise<LibraryResponse | null> => {
    reloadAbortRef.current?.abort();
    const controller = new AbortController();
    reloadAbortRef.current = controller;
    const seq = ++reloadSeq.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await fetchCreativeLibrary({
        base,
        filters: filtersRef.current,
        expectedRole: role,
        signal: controller.signal,
        force: true,
      });
      if (seq !== reloadSeq.current || controller.signal.aborted) return null;
      applyLoadedLibrary(next);
      return next;
    } catch (err) {
      if (seq !== reloadSeq.current || controller.signal.aborted) return null;
      if (err instanceof LibraryApiError) {
        handlePossibleAuthError(err);
        setLoadError(err.message);
      } else {
        setLoadError("Could not load the creative library. Check your connection and try again.");
      }
      setLoading(false);
      return null;
    } finally {
      if (reloadAbortRef.current === controller) reloadAbortRef.current = null;
    }
  }, [base, role, applyLoadedLibrary, handlePossibleAuthError]);

  // Fetch Creative Library data whenever filters change (SWR: skip fetch on fresh cache hit).
  useEffect(() => {
    reloadAbortRef.current?.abort();
    const seq = ++reloadSeq.current;
    const cached = getCachedCreativeLibraryEntry({ base, filters, expectedRole: role });
    if (cached && !cached.stale) {
      return;
    }
    return scheduleCancellable(
      (signal) => fetchCreativeLibrary({ base, filters, expectedRole: role, signal }),
      {
        onSuccess: (next) => {
          if (seq !== reloadSeq.current) return;
          applyLoadedLibrary(next);
        },
        onError: (err) => {
          if (seq !== reloadSeq.current) return;
          if (err instanceof LibraryApiError) {
            handlePossibleAuthError(err);
            setLoadError(err.message);
          } else {
            setLoadError("Could not load the creative library. Check your connection and try again.");
          }
          setLoading(false);
        },
      },
    );
  }, [base, filters, role, applyLoadedLibrary, handlePossibleAuthError]);

  // Refresh cleanly when workspace metrics update in Realtime (verify selection first).
  useEffect(() => {
    function onMetricsUpdated(event: Event) {
      if (updatedWorkspaceId(event) !== workspaceId) return;
      workspaceCache.invalidateWorkspace(workspaceId);
      void verifyWorkspaceSwitch().then((ok) => {
        if (ok) void reloadLibrary();
      });
    }
    window.addEventListener(metricsUpdatedEvent, onMetricsUpdated);
    return () => window.removeEventListener(metricsUpdatedEvent, onMetricsUpdated);
  }, [workspaceId, verifyWorkspaceSwitch, reloadLibrary]);

  useEffect(
    () => () => {
      reloadAbortRef.current?.abort();
      verifier.abort();
    },
    [verifier],
  );

  function selectPreset(mode: LibraryRangeMode) {
    setCustomError(null);
    if (mode === "custom") {
      setCustomOpen(true);
      setCustomFrom(data?.date_from ?? filters.from);
      setCustomTo(data?.date_to ?? filters.to);
      return;
    }
    setCustomOpen(false);
    setLoading(true);
    trackFilterChange({ ...filtersRef.current, mode });
    setFilters((current) => ({ ...current, mode, offset: 0 }));
  }

  function applyCustomRange(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const issue = customRangeError(customFrom, customTo);
    if (issue) {
      setCustomError(issue);
      return;
    }
    setCustomError(null);
    setLoading(true);
    const next = {
      ...filtersRef.current,
      mode: "custom" as const,
      from: customFrom,
      to: customTo,
      offset: 0,
    };
    trackFilterChange(next);
    setFilters(next);
  }

  function clearFilters() {
    setSearchInput("");
    setCustomOpen(false);
    setCustomError(null);
    setLoading(true);
    setFilters(defaultLibraryFilters(today));
  }

  async function handleStarterTags() {
    if (starterBusy) return;
    setStarterBusy(true);
    setActionNotice(null);
    try {
      const tagGroups = await addStarterTagGroups(base);
      trackEvent({
        event: "creative_library_tag_created",
        role,
        route: pathname,
        source: "empty_state",
      });
      setData((current) => (current ? { ...current, tagGroups } : current));
      setActionNotice({ kind: "status", text: "Starter tags added: Style and Hook Type." });
    } catch (err) {
      handlePossibleAuthError(err);
      setActionNotice({
        kind: "error",
        text: err instanceof Error && err.message ? err.message : "Could not add starter tags.",
      });
    } finally {
      setStarterBusy(false);
    }
  }

  async function handleSaveCell(adId: number, columnId: number, value: LibraryCellValue | null) {
    try {
      const saved = await saveLibraryCell(base, { ad_id: adId, column_id: columnId, value });
      setData((current) => {
        if (!current) return current;
        if (current.role === "editor") {
          return {
            ...current,
            items: current.items.map((item) =>
              item.ad_id === adId
                ? { ...item, cells: updateCellMap(item.cells, columnId, saved.value) }
                : item,
            ),
          };
        }
        return {
          ...current,
          items: current.items.map((item) =>
            item.ad_id === adId
              ? { ...item, cells: updateCellMap(item.cells, columnId, saved.value) }
              : item,
          ),
        };
      });
    } catch (err) {
      handlePossibleAuthError(err);
      throw err;
    }
  }

  async function handleToggleTag(adId: number, tagOptionId: number, applied: boolean) {
    try {
      const nextIds = await toggleAdTag(base, adId, { tag_option_id: tagOptionId, applied });
      setData((current) => {
        if (!current) return current;
        if (current.role === "editor") {
          return {
            ...current,
            items: current.items.map((item) =>
              item.ad_id === adId ? { ...item, tag_option_ids: nextIds } : item,
            ),
          };
        }
        return {
          ...current,
          items: current.items.map((item) =>
            item.ad_id === adId ? { ...item, tag_option_ids: nextIds } : item,
          ),
        };
      });
    } catch (err) {
      handlePossibleAuthError(err);
      throw err;
    }
  }

  const columns = data?.columns ?? [];
  const filterEditors = data?.editors ?? [];
  const tagGroups = useMemo(() => sortByPosition(data?.tagGroups ?? []), [data?.tagGroups]);
  const hasActiveFilters =
    filters.search !== "" ||
    filters.editorId !== null ||
    filters.tagOptionIds.length > 0 ||
    filters.mode !== "30d";
  const pageInfo = paginationBounds(data?.total ?? 0, filters.limit, filters.offset);
  const showPagination = (data?.total ?? 0) > filters.limit || filters.offset > 0;

  if (blockedTarget) {
    return (
      <div
        role="alert"
        className="mx-auto my-8 flex max-w-lg flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm"
      >
        <span>Your active workspace or role changed in another tab.</span>
        <Button
          type="button"
          size="sm"
          onClick={() => {
            clearAutoReloadGuard();
            window.location.assign(blockedTarget);
          }}
        >
          Reload workspace
        </Button>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1600px] min-w-0 flex-col gap-4">
      <StreamedCacheSeeder promise={initialLibraryPromise} onData={handleStreamedLibrary} />
      {/* Toolbar */}
      <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3.5 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Date presets */}
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Date range presets"
              className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-background p-0.5"
            >
              {LIBRARY_PRESETS.map((preset) => {
                const active = !customOpen && filters.mode === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectPreset(preset)}
                    className={cn(
                      "h-7 cursor-pointer rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      active
                        ? "bg-primary text-primary-foreground shadow-xs"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    {PRESET_LABELS[preset]}
                  </button>
                );
              })}
              <button
                type="button"
                aria-pressed={customOpen || filters.mode === "custom"}
                onClick={() => selectPreset("custom")}
                className={cn(
                  "h-7 cursor-pointer rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  customOpen || filters.mode === "custom"
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                Custom
              </button>
            </div>
            {data && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {data.date_from} – {data.date_to}
              </span>
            )}
          </div>

          {/* Manage buttons */}
          <div className="flex flex-wrap items-center gap-2">
            {data && tagGroups.length === 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={starterBusy}
                onClick={() => void handleStarterTags()}
              >
                <Plus aria-hidden data-icon="inline-start" />
                {starterBusy ? "Adding…" : "Add starter tags"}
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" onClick={() => setColumnsOpen(true)}>
              <Columns3 aria-hidden data-icon="inline-start" />
              Manage Columns
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setTagsOpen(true)}>
              <Tags aria-hidden data-icon="inline-start" />
              Manage Tags
            </Button>
          </div>
        </div>

        {/* Custom range inputs */}
        {customOpen && (
          <form
            onSubmit={applyCustomRange}
            className="flex flex-wrap items-end gap-2.5 rounded-lg border border-border bg-background p-3"
          >
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium sm:flex-none">
              From
              <Input
                type="date"
                required
                value={customFrom}
                onChange={(event) => {
                  setCustomFrom(event.target.value);
                  if (customError) setCustomError(null);
                }}
              />
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium sm:flex-none">
              To
              <Input
                type="date"
                required
                value={customTo}
                onChange={(event) => {
                  setCustomTo(event.target.value);
                  if (customError) setCustomError(null);
                }}
              />
            </label>
            <Button type="submit" size="default">
              Apply range
            </Button>
            {customError && (
              <p role="alert" className="w-full text-xs text-destructive">
                {customError}
              </p>
            )}
          </form>
        )}

        {/* Search + Editor filter */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-0 flex-1 basis-52">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              maxLength={MAX_SEARCH_LENGTH}
              aria-label="Search creatives"
              placeholder={
                isManager
                  ? "Search ads, campaigns, products, editors…"
                  : "Search ads or editors…"
              }
              className="h-9 bg-background pl-8"
            />
          </div>
          <label className="flex min-w-0 items-center gap-2">
            <span className="sr-only">Filter by editor</span>
            <NativeSelect
              aria-label="Filter by editor"
              value={filters.editorId === null ? "" : String(filters.editorId)}
              onChange={(event) => {
                const raw = event.target.value;
                const editorId = raw ? Number(raw) : null;
                setLoading(true);
                trackFilterChange({ ...filtersRef.current, editorId });
                setFilters((current) => ({
                  ...current,
                  editorId,
                  offset: 0,
                }));
              }}
              wrapperClassName="min-w-40"
              className="h-9 w-full rounded-lg border border-input bg-background px-2 text-sm"
            >
              <option value="">All editors</option>
              {filterEditors.map((editor) => (
                <option key={editor.editor_id} value={String(editor.editor_id)}>
                  {editor.display_name}
                </option>
              ))}
            </NativeSelect>
          </label>
          {hasActiveFilters && (
            <Button type="button" variant="ghost" size="sm" onClick={clearFilters}>
              <X aria-hidden data-icon="inline-start" />
              Reset filters
            </Button>
          )}
        </div>

        {/* Grouped tag filter chips */}
        {tagGroups.length > 0 && (
          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {tagGroups.map((group) => (
                <div
                  key={group.id}
                  role="group"
                  aria-label={`${group.name} tags`}
                  className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
                >
                  <span className="min-w-0 text-xs font-semibold wrap-anywhere text-muted-foreground">
                    {group.name}:
                  </span>
                  {group.options.length === 0 ? (
                    <span className="text-xs text-muted-foreground">—</span>
                  ) : (
                    sortByPosition(group.options).map((option) => {
                      const active = filters.tagOptionIds.includes(option.id);
                      const colors = active ? tagBadgeColors(option.color) : null;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            const nextTagIds = toggleTagFilter(
                              filtersRef.current.tagOptionIds,
                              option.id,
                            );
                            setLoading(true);
                            trackFilterChange({ ...filtersRef.current, tagOptionIds: nextTagIds });
                            setFilters((current) => ({
                              ...current,
                              tagOptionIds: toggleTagFilter(current.tagOptionIds, option.id),
                              offset: 0,
                            }));
                          }}
                          style={colors ?? undefined}
                          className={cn(
                            "inline-flex min-h-6 max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-left text-xs font-medium wrap-anywhere transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                            active
                              ? !colors && "border-primary bg-primary text-primary-foreground"
                              : "border-border bg-background text-foreground hover:bg-muted",
                          )}
                        >
                          {!active && option.color && (
                            <span
                              aria-hidden
                              style={{ backgroundColor: option.color }}
                              className="size-2 shrink-0 rounded-full"
                            />
                          )}
                          {option.name}
                        </button>
                      );
                    })
                  )}
                </div>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              Matches any selected tag within a group, and all selected groups.
            </p>
          </div>
        )}
      </section>

      {/* Action feedback */}
      {actionNotice && (
        <p
          role={actionNotice.kind === "error" ? "alert" : "status"}
          className={cn(
            "rounded-lg border px-3 py-2 text-xs",
            actionNotice.kind === "error"
              ? "border-destructive/30 bg-destructive/10 text-destructive"
              : "border-border bg-card text-foreground",
          )}
        >
          {actionNotice.text}
        </p>
      )}

      {/* Load error */}
      {loadError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
        >
          <span>{loadError}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void reloadLibrary()}>
            Retry
          </Button>
        </div>
      )}

      {/* Summary + Pagination (top) */}
      {data && !loadError && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {data.total === 0
              ? "0 creatives"
              : showPagination
                ? `Showing ${pageInfo.start}–${pageInfo.end} of ${data.total} creatives`
                : `${data.total} ${data.total === 1 ? "creative" : "creatives"}`}
            {loading && " · Updating…"}
          </span>
          {showPagination && (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!pageInfo.hasPrev || loading}
                onClick={() => {
                  setLoading(true);
                  setFilters((current) => ({
                    ...current,
                    offset: Math.max(0, current.offset - current.limit),
                  }));
                }}
              >
                <ChevronLeft aria-hidden data-icon="inline-start" />
                Previous
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!pageInfo.hasNext || loading}
                onClick={() => {
                  setLoading(true);
                  setFilters((current) => ({
                    ...current,
                    offset: current.offset + current.limit,
                  }));
                }}
              >
                Next
                <ChevronRight aria-hidden data-icon="inline-end" />
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Table / Empty / Loading */}
      {loading && data === null ? (
        <div
          role="status"
          className="rounded-xl border border-border bg-card px-6 py-12 text-center text-sm text-muted-foreground"
        >
          Loading creative library…
        </div>
      ) : data && !loadError && data.items.length === 0 ? (
        <Empty className="rounded-xl border border-dashed border-border bg-card py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Film aria-hidden />
            </EmptyMedia>
            <EmptyTitle>No matching creatives</EmptyTitle>
            <EmptyDescription>
              {hasActiveFilters
                ? "Try clearing your search, editor, or tag filters."
                : "No ads are synced in this workspace yet."}
            </EmptyDescription>
          </EmptyHeader>
          {hasActiveFilters && (
            <EmptyContent>
              <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
                Reset filters
              </Button>
            </EmptyContent>
          )}
        </Empty>
      ) : data && !loadError ? (
        <LibraryTable
          workspaceId={workspaceId}
          isManager={isManager}
          items={data.items}
          columns={columns}
          tagGroups={tagGroups}
          onSaveCell={handleSaveCell}
          onToggleTag={handleToggleTag}
          onOpenManageTags={() => setTagsOpen(true)}
        />
      ) : null}

      {/* Bottom pagination */}
      {data && !loadError && showPagination && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">
            Showing {pageInfo.start}–{pageInfo.end} of {data.total} creatives
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!pageInfo.hasPrev || loading}
              onClick={() => {
                setLoading(true);
                setFilters((current) => ({
                  ...current,
                  offset: Math.max(0, current.offset - current.limit),
                }));
              }}
            >
              <ChevronLeft aria-hidden data-icon="inline-start" />
              Previous
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!pageInfo.hasNext || loading}
              onClick={() => {
                setLoading(true);
                setFilters((current) => ({
                  ...current,
                  offset: current.offset + current.limit,
                }));
              }}
            >
              Next
              <ChevronRight aria-hidden data-icon="inline-end" />
            </Button>
          </div>
        </div>
      )}

      <ManageColumnsDialog
        open={columnsOpen}
        onOpenChange={setColumnsOpen}
        base={base}
        role={role}
        columns={columns}
        onChanged={reloadLibrary}
        onAuthError={handlePossibleAuthError}
      />
      <ManageTagsDialog
        open={tagsOpen}
        onOpenChange={setTagsOpen}
        base={base}
        role={role}
        tagGroups={tagGroups}
        onChanged={reloadLibrary}
        onAuthError={handlePossibleAuthError}
      />
    </div>
  );
}
