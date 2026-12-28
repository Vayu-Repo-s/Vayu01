"use client";

import { CloudPrompt, useCloudAccess } from "../_billing/view";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Film, Link2, ScanSearch, Search } from "lucide-react";
import { trackEvent } from "@/instrumentation-client";
import type { WorkspaceRole } from "@/lib/api/http";
import type { CampaignNode, LinkScope, DirectLink, Assignment } from "@/lib/connect/ad-tree";
import type { Suggestion } from "@/lib/connect/suggestions";
import type { NamedRow } from "@/lib/connect/load";
import { isHttpsUrl } from "@/lib/validation/https-url";
import { FilterPopover } from "@/components/filter-popover";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { roles } from "../_analytics/model";
import { metricsUpdatedEvent } from "../shell";
import {
  approval,
  classifySummary,
  linkBody,
  linkLabel,
  updatedWorkspaceId,
  workspaceIdFromBase,
  WORKSPACE_DEFAULT_PRODUCT,
} from "./model";
import { useFocusReturn } from "./confirm-focus";
import { NativeSelect } from "./native-select";
import { api, Control, grid, selectClass, useAction, useResource } from "./shared";

type Tree = { campaigns: CampaignNode[]; editors: NamedRow[]; products: NamedRow[] };
type Target = {
  name: string;
  scope: LinkScope;
  id: number;
  path: string;
  thumbnail_url?: string | null;
  links: DirectLink[];
  inherited?: Omit<Assignment, "inherited">[];
};
type QueueGroupKey = "ready" | "review" | "linked" | "inherited";

const scopes = { campaign: "Campaign", ad_set: "Ad set", ad: "Ad" };
const keyOf = (t: { scope: LinkScope; id: number }) => t.scope + ":" + t.id;

const groupMeta: Record<
  QueueGroupKey,
  { title: string; dot: string; description: string }
> = {
  ready: {
    title: "Ready to approve",
    dot: "bg-amber-500",
    description: "Unique name match found — approve in one click.",
  },
  review: {
    title: "Needs manual review",
    dot: "bg-primary",
    description: "Unlinked items without a unique suggestion.",
  },
  linked: {
    title: "Linked",
    dot: "bg-emerald-500",
    description: "Assigned directly at this scope.",
  },
  inherited: {
    title: "Inherited only",
    dot: "bg-muted-foreground/50",
    description: "Receiving assignments from an ad set or campaign.",
  },
};

const groupOrder: readonly QueueGroupKey[] = ["ready", "review", "linked", "inherited"];

async function readTree(base: string, signal: AbortSignal) {
  const [tree, suggestions] = await Promise.all([
    api<Tree>(base + "/ad-tree", "GET", undefined, signal),
    api<{ suggestions: Suggestion[] }>(base + "/link-suggestions", "GET", undefined, signal),
  ]);
  const targets: Target[] = [];
  for (const c of tree.campaigns) {
    targets.push({ scope: "campaign", id: c.id, name: c.name, path: c.meta_campaign_id, links: c.links });
    for (const s of c.ad_sets) {
      targets.push({
        scope: "ad_set",
        id: s.id,
        name: s.name,
        path: c.name + " / " + s.meta_adset_id,
        links: s.links,
        inherited: c.links
          .filter((link) => !s.links.some((direct) => direct.role === link.role))
          .map((link) => ({
            ...link,
            link_id: link.id,
            source_scope: "campaign",
          })),
      });
      for (const a of s.ads)
        targets.push({
          scope: "ad",
          id: a.id,
          name: a.name,
          path: c.name + " / " + s.name + " / " + a.meta_ad_id,
          thumbnail_url: a.thumbnail_url,
          links: a.links,
          inherited: a.assignments.filter((v) => v.inherited),
        });
    }
  }
  const mapped = new Set(targets.filter((t) => t.links.length || t.inherited?.length).map(keyOf));
  return {
    targets,
    editors: tree.editors,
    products: tree.products,
    suggestions: new Map(
      suggestions.suggestions.filter((s) => !mapped.has(keyOf(s.target))).map((s) => [keyOf(s.target), s]),
    ),
  };
}

export function parseConnectFilter(value: string | null | undefined): string {
  return value === "ready" || value === "review" || value === "linked" ? value : "all";
}

function classifyTarget(t: Target, suggestions: Map<string, Suggestion>): QueueGroupKey {
  if (t.links.length > 0) return "linked";
  if (approval(suggestions.get(keyOf(t)))) return "ready";
  if (t.inherited && t.inherited.length > 0) return "inherited";
  return "review";
}

const toolbarSelect =
  "h-8 min-w-0 cursor-pointer rounded-lg border border-input bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring";

const PAGE_SIZE = 30;
const initialGroupLimits = (): Record<QueueGroupKey, number> => ({
  ready: PAGE_SIZE,
  review: PAGE_SIZE,
  linked: PAGE_SIZE,
  inherited: PAGE_SIZE,
});

/** Returns a trimmed https:// thumbnail URL accepted by isHttpsUrl, or null. */
export function safeAdThumbnailUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim();
  return trimmed && isHttpsUrl(trimmed) ? trimmed : null;
}

/** Thumbnail tile for an ad row; falls back on null, invalid URLs, or expired/broken CDN images. */
export function AdThumbnail({ url, name }: { url: string | null; name: string }) {
  const safe = safeAdThumbnailUrl(url);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [prevSafe, setPrevSafe] = useState<string | null>(safe);
  if (prevSafe !== safe) {
    setPrevSafe(safe);
    setFailedUrl(null);
  }
  const showImage = safe !== null && failedUrl !== safe;
  return (
    <span className="relative grid h-14 w-11 shrink-0 place-items-center overflow-hidden rounded-lg border border-border bg-secondary text-muted-foreground">
      <Film aria-hidden className="size-4" />
      {showImage && (
        // External Meta ad thumbnails use short-lived CDN URLs from varying HTTPS hosts.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={safe}
          src={safe}
          alt={name ? `Thumbnail for ${name}` : ""}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="absolute inset-0 size-full object-cover"
          onError={() => setFailedUrl(safe)}
        />
      )}
    </span>
  );
}

function AutoLinkedBadge() {
  return (
    <Badge
      variant="outline"
      className="text-[11px] font-normal text-muted-foreground"
      title="Linked automatically from the ad set name. Unlink it to override."
    >
      Auto-linked
    </Badge>
  );
}

/** Manual assignment: the editor and role are required; no product means the workspace targets apply. */
export function AssignForm({
  target,
  editors,
  products,
  busy,
  onSave,
  onCancel,
}: {
  target: Pick<Target, "scope" | "id" | "links">;
  editors: NamedRow[];
  products: NamedRow[];
  busy: boolean;
  onSave: (body: ReturnType<typeof linkBody>) => void;
  onCancel: () => void;
}) {
  return (
    <form
      method="post"
      className="ml-6 rounded-xl border border-border bg-muted/20 p-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(linkBody({ fields: new FormData(event.currentTarget), target: { scope: target.scope, id: target.id } }));
      }}
    >
      <fieldset disabled={busy} className={grid}>
        <Control label="Editor">
          <NativeSelect required wrapperClassName="w-full" className={selectClass} name="editor_id" defaultValue="">
            <option disabled value="">
              Select…
            </option>
            {editors
              .filter((v) => v.is_active)
              .map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
          </NativeSelect>
        </Control>
        <Control label="Product (optional)">
          <NativeSelect wrapperClassName="w-full" className={selectClass} name="product_id" defaultValue="">
            <option value="">{WORKSPACE_DEFAULT_PRODUCT}</option>
            {products
              .filter((v) => v.is_active)
              .map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
          </NativeSelect>
        </Control>
        <Control label="Role">
          <NativeSelect name="role" required wrapperClassName="w-full" className={selectClass} defaultValue="">
            <option disabled value="">
              Select…
            </option>
            {Object.entries(roles).map(([k, v]) => (
              <option key={k} value={k} disabled={target.links.some((l) => l.role === k)}>
                {v}
              </option>
            ))}
          </NativeSelect>
        </Control>
        <div className="col-span-full flex gap-2">
          <Button size="sm">Save assignment</Button>
          <Button size="sm" type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

export function Connect({ base, role }: { base: string; role?: WorkspaceRole }) {
  const cloud = useCloudAccess();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { data, notice, reload } = useResource(base, readTree);
  const [search, searchFor] = useState("");
  const [scope, choose] = useState<LinkScope>("ad");
  const [filter, filterBy] = useState(() => parseConnectFilter(searchParams.get("filter")));
  const [groupLimits, setGroupLimits] = useState<Record<QueueGroupKey, number>>(initialGroupLimits);
  const [manual, open] = useState("");
  const [confirmUnlink, setConfirmUnlink] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState<Set<QueueGroupKey>>(() => new Set());
  const action = useAction();
  const focusReturn = useFocusReturn();
  const workspaceId = workspaceIdFromBase(base);

  // A sync or the classifier may have linked ad sets: refetch the tree and suggestions.
  useEffect(() => {
    if (workspaceId === null) return;
    function refresh(event: Event) {
      if (updatedWorkspaceId(event) === workspaceId) reload();
    }
    window.addEventListener(metricsUpdatedEvent, refresh);
    return () => window.removeEventListener(metricsUpdatedEvent, refresh);
  }, [workspaceId, reload]);

  function resetPagination() {
    setGroupLimits(initialGroupLimits());
  }

  function save(body: object) {
    void action.run(async () => {
      await api(base + "/links", "POST", body);
      trackEvent({ event: "ad_assigned", role, route: pathname, source: "page" });
      open("");
      reload();
      return "Assignment saved.";
    });
  }

  function unlink(linkId: number) {
    void action.run(async () => {
      await api(base + "/links/" + linkId, "DELETE");
      setConfirmUnlink(null);
      reload();
      return "Assignment removed.";
    });
  }

  function toggleGroup(group: QueueGroupKey) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  }

  const normalizedSearch = search.trim().toLowerCase();
  const matches =
    data?.targets.filter((t) => {
      if (t.scope !== scope || !(t.path + " " + t.name).toLowerCase().includes(normalizedSearch))
        return false;
      if (filter === "ready") return !!approval(data.suggestions.get(keyOf(t)));
      if (filter === "linked") return t.links.length > 0;
      if (filter === "review")
        return !t.links.length && !t.inherited?.length && !approval(data.suggestions.get(keyOf(t)));
      return true;
    }) ?? [];

  // Group all matching targets first so large earlier groups never hide later review categories.
  const grouped = (() => {
    if (!data) return [];
    const buckets: Record<QueueGroupKey, Target[]> = {
      ready: [],
      review: [],
      linked: [],
      inherited: [],
    };
    for (const target of matches) {
      buckets[classifyTarget(target, data.suggestions)].push(target);
    }
    return groupOrder
      .map((group) => ({
        group,
        total: buckets[group].length,
        items: buckets[group].slice(0, groupLimits[group]),
      }))
      .filter((entry) => entry.total > 0);
  })();

  // Links the classifier made, so an ad that inherits one can say so too.
  const autoLinkIds = new Set(
    (data?.targets ?? []).flatMap((t) => t.links.filter((link) => link.source === "auto_ai").map((link) => link.id)),
  );

  function describe(link: Pick<DirectLink, "role" | "editor_id" | "product_id">) {
    return linkLabel({ link, editors: data?.editors, products: data?.products });
  }

  function classify() {
    void action.run(async () => {
      const result = await api(base + "/classify-ad-sets", "POST");
      reload();
      return classifySummary(result);
    }, "Classifying ad sets… this can take a minute.");
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        {data && (
          <span className="mr-auto text-xs text-muted-foreground tabular-nums">
            {matches.length} {matches.length === 1 ? "item" : "items"}
          </span>
        )}
        <CloudPrompt feature="AI Auto-Classify" />
        {cloud && <Button
          size="sm"
          variant="outline"
          disabled={action.busy}
          title="Match unlinked Meta API ad sets to editors from their names (CSV-only accounts are skipped and linked manually). Matches are linked without a product; you can unlink any of them."
          onClick={classify}
        >
          <ScanSearch aria-hidden size={14} />
          Auto-classify ad sets
        </Button>}
        <FilterPopover
          label="Filter creative assignments"
          active={Number(scope !== "ad") + Number(filter !== "all") + Number(normalizedSearch !== "")}
        >
          <div className="flex flex-col gap-2">
            <NativeSelect
              wrapperClassName="w-full"
              aria-label="Scope level"
              className={toolbarSelect}
              value={scope}
              onChange={(e) => {
                const next = e.target.value;
                if (next === "campaign" || next === "ad_set" || next === "ad") {
                  choose(next);
                  filterBy("all");
                  setConfirmUnlink(null);
                  resetPagination();
                }
              }}
            >
              {Object.entries(scopes).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              wrapperClassName="w-full"
              aria-label="Assignment status filter"
              className={toolbarSelect}
              value={filter}
              onChange={(e) => {
                filterBy(e.target.value);
                setConfirmUnlink(null);
                resetPagination();
              }}
            >
              <option value="all">All statuses</option>
              <option value="ready">Ready to approve</option>
              <option value="review">Needs manual review</option>
              <option value="linked">Linked</option>
            </NativeSelect>
            <div className="relative">
              <Search
                aria-hidden
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                aria-label="Search name or Meta ID"
                placeholder="Search name or Meta ID"
                value={search}
                className="h-8 bg-background pl-8 text-xs"
                onChange={(e) => {
                  searchFor(e.target.value);
                  resetPagination();
                }}
              />
            </div>
          </div>
        </FilterPopover>
      </div>

      {notice}
      <div aria-live="polite">{action.notice}</div>

      {data && !matches.length && (
        <div className="rounded-2xl border border-dashed border-border bg-muted/15 py-12 text-center text-sm text-muted-foreground">
          No matches. Check your filters or import ads in Data &amp; Settings.
        </div>
      )}

      {data && grouped.length > 0 && (
        <div className="flex flex-col gap-4">
          {grouped.map(({ group, total, items }) => {
            if (items.length === 0) return null;
            const meta = groupMeta[group];
            const isCollapsed = collapsed.has(group);
            return (
              <section
                key={group}
                aria-label={meta.title}
                className="overflow-hidden rounded-xl border border-border bg-card"
              >
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleGroup(group)}
                  className="flex w-full cursor-pointer items-center justify-between gap-3 bg-muted/35 px-4 py-2.5 text-left outline-none transition-colors hover:bg-muted/55 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {isCollapsed ? (
                      <ChevronRight aria-hidden size={15} className="shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronDown aria-hidden size={15} className="shrink-0 text-muted-foreground" />
                    )}
                    <span className={cn("size-2 shrink-0 rounded-full", meta.dot)} aria-hidden />
                    <span className="truncate text-sm font-semibold">{meta.title}</span>
                    <span className="rounded-full bg-background px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums text-muted-foreground ring-1 ring-border">
                      {total}
                    </span>
                  </span>
                  <span className="hidden text-xs text-muted-foreground sm:inline">
                    {meta.description}
                  </span>
                </button>

                {!isCollapsed && (
                  <>
                    <ul className="divide-y divide-border border-t border-border">
                      {items.map((t) => {
                      const key = keyOf(t);
                      const suggestion = data.suggestions.get(key);
                      const body = approval(suggestion);
                      return (
                        <li key={key} className="flex flex-col gap-2.5 px-4 py-3 text-sm">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
                              {t.scope === "ad" ? (
                                <AdThumbnail url={t.thumbnail_url ?? null} name={t.name} />
                              ) : (
                                <Link2
                                  aria-hidden
                                  size={15}
                                  className="mt-0.5 shrink-0 text-muted-foreground"
                                />
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-medium wrap-anywhere">{t.name}</span>
                                  <Badge variant="outline" className="text-[11px] font-normal">
                                    {scopes[t.scope]}
                                  </Badge>
                                </div>
                                <p className="mt-0.5 truncate text-xs text-muted-foreground" title={t.path}>
                                  {t.path}
                                </p>
                              </div>
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={action.busy}
                              onClick={() => open(manual === key ? "" : key)}
                            >
                              {manual === key ? "Cancel" : "Assign manually"}
                            </Button>
                          </div>

                          {(t.links.length > 0 || (t.inherited && t.inherited.length > 0)) && (
                            <div className="flex flex-col gap-1.5 pl-6">
                              {t.links.map((link) => {
                                const confirming = confirmUnlink === link.id;
                                return (
                                  <div
                                    key={link.id}
                                    className="flex flex-wrap items-center gap-2 text-xs"
                                  >
                                    <Badge variant="secondary" className="text-[11px]">
                                      Linked
                                    </Badge>
                                    <span className="text-foreground">{describe(link)}</span>
                                    {link.source === "auto_ai" && <AutoLinkedBadge />}
                                    {confirming ? (
                                      <span className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted px-2 py-1">
                                        <span className="text-muted-foreground">
                                          Remove from this {scopes[t.scope].toLowerCase()}?
                                        </span>
                                        <Button
                                          size="sm"
                                          variant="destructive"
                                          className="h-6 px-2 text-xs"
                                          disabled={action.busy}
                                          onClick={() => unlink(link.id)}
                                        >
                                          Confirm
                                        </Button>
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          className="h-6 px-2 text-xs"
                                          autoFocus
                                          disabled={action.busy}
                                          onClick={() => {
                                            focusReturn.cancel("unlink:" + link.id);
                                            setConfirmUnlink(null);
                                          }}
                                        >
                                          Cancel
                                        </Button>
                                      </span>
                                    ) : (
                                      <Button
                                        ref={focusReturn.trigger("unlink:" + link.id)}
                                        size="sm"
                                        variant="ghost"
                                        className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
                                        disabled={action.busy}
                                        onClick={() => setConfirmUnlink(link.id)}
                                      >
                                        Unlink
                                      </Button>
                                    )}
                                  </div>
                                );
                              })}
                              {t.inherited?.map((a) => (
                                <p key={a.link_id} className="text-xs text-muted-foreground">
                                  Inherited from {a.source_scope.replace("_", " ")} · {describe(a)}
                                  {autoLinkIds.has(a.link_id) && (
                                    <>
                                      {" "}
                                      <AutoLinkedBadge />
                                    </>
                                  )}
                                </p>
                              ))}
                            </div>
                          )}

                          {body ? (
                            <div className="ml-6 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2 text-xs">
                              <span className="font-medium text-foreground">
                                Suggested · {describe(body)}
                              </span>
                              <Button size="sm" disabled={action.busy} onClick={() => save(body)}>
                                Approve
                              </Button>
                            </div>
                          ) : (
                            suggestion && (
                              <p className="pl-6 text-xs text-muted-foreground">
                                No unique match. Choose an editor and role manually; the product is optional.
                              </p>
                            )
                          )}

                          {manual === key && (
                            <AssignForm
                              target={t}
                              editors={data.editors}
                              products={data.products}
                              busy={action.busy}
                              onSave={save}
                              onCancel={() => open("")}
                            />
                          )}
                        </li>
                      );
                    })}
                    </ul>
                    {total > items.length && (
                      <div className="flex justify-center border-t border-border bg-muted/20 px-4 py-2.5">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            setGroupLimits((prev) => ({
                              ...prev,
                              [group]: prev[group] + PAGE_SIZE,
                            }))
                          }
                        >
                          Show more ({total - items.length} remaining)
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
