"use client";

import { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock3,
  Plus,
  RefreshCw,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { FilterPopover } from "@/components/filter-popover";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { InitialsAvatar, ModalDialog } from "../_manage/section-tabs";
import { NativeSelect } from "../_manage/native-select";
import { useResource } from "../_manage/shared";
import { BriefForm, EditorOptions, Options, ProductOptions, SubmitVideoForm, Workflow } from "./forms";
import {
  actions,
  linkError,
  listUrl,
  roles,
  statuses,
  type Brief,
  type Catalog,
  type Detail,
  type Filters,
} from "./model";

type Props = { base: string };

const statusOrder: readonly Brief["status"][] = [
  "waiting_for_review",
  "revising",
  "in_progress",
  "assigned",
  "approved",
  "cancelled",
];

const closedStatuses = new Set<Brief["status"]>(["approved", "cancelled"]);

function StatusGlyph({ status }: { status: Brief["status"] }) {
  switch (status) {
    case "approved":
      return <CheckCircle2 aria-hidden size={16} className="shrink-0 text-emerald-600" />;
    case "waiting_for_review":
      return <Clock3 aria-hidden size={16} className="shrink-0 text-amber-600" />;
    case "revising":
      return <RotateCcw aria-hidden size={16} className="shrink-0 text-primary" />;
    case "in_progress":
      return <Circle aria-hidden size={16} className="shrink-0 fill-primary/15 text-primary" />;
    case "cancelled":
      return <XCircle aria-hidden size={16} className="shrink-0 text-muted-foreground" />;
    case "assigned":
    default:
      return <Circle aria-hidden size={16} className="shrink-0 text-muted-foreground/70" />;
  }
}

function StatusBadgeTone(status: Brief["status"], actionable: boolean) {
  if (status === "approved") return "bg-emerald-500/12 text-emerald-700 border-transparent";
  if (status === "waiting_for_review") return "bg-amber-500/12 text-amber-800 border-transparent";
  if (status === "revising" || status === "in_progress")
    return "bg-sidebar-accent text-sidebar-accent-foreground border-transparent";
  if (actionable) return "bg-primary text-primary-foreground border-transparent";
  return "bg-muted text-muted-foreground border-transparent";
}

function isOverdue(brief: Brief): boolean {
  if (!brief.due_at || closedStatuses.has(brief.status)) return false;
  const ms = Date.parse(brief.due_at);
  return Number.isFinite(ms) && ms < Date.now();
}

export function ManagerBriefs({ base }: Props) {
  const editors = useResource<Pick<Catalog, "editors">>(`${base}/editors?include_inactive=true`);
  const products = useResource<Pick<Catalog, "products">>(`${base}/products?include_inactive=true`);
  if (!editors.data || !products.data)
    return (
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        <h1 className="text-2xl font-semibold tracking-tight">Submissions</h1>
        {editors.error || products.error ? (
          <>
            {editors.error && editors.notice}
            {products.error && products.notice}
          </>
        ) : (
          editors.notice ?? products.notice
        )}
      </div>
    );
  return (
    <Board
      base={base}
      catalog={{ editors: editors.data.editors, products: products.data.products }}
      reloadCatalog={() => {
        editors.reload();
        products.reload();
      }}
    />
  );
}

export function AssignedBriefs({ base }: Props) {
  // Membership and assignment are checked by the briefs API, including on detail reads.
  // Editors can't read /products; the options route returns names only.
  const options = useResource<Pick<Catalog, "products">>(`${base}/briefs/options`);
  return <Board base={base} options={options} />;
}

function formatDate(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function formatShortDue(value: string) {
  return new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function initialBriefFilters(): Filters {
  if (typeof window === "undefined") return {};
  const params = new URLSearchParams(window.location.search);
  const next: Filters = {};
  const status = params.get("status");
  if (status && Object.hasOwn(statuses, status)) next.status = status;
  const productId = params.get("product_id");
  if (productId && /^[1-9]\d*$/.test(productId)) next.product_id = productId;
  const editorId = params.get("editor_id");
  if (editorId && /^[1-9]\d*$/.test(editorId)) next.editor_id = editorId;
  const role = params.get("role");
  if (role && Object.hasOwn(roles, role)) next.role = role;
  return next;
}

const compactSelect =
  "h-8 min-w-0 cursor-pointer rounded-lg border border-input bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring";

type BoardProps = Props &
  (
    | { catalog: Catalog; reloadCatalog: () => void; options?: never }
    | {
        options: ReturnType<typeof useResource<Pick<Catalog, "products">>>;
        catalog?: never;
        reloadCatalog?: never;
      }
  );

function SelfSubmitted({ source }: { source: Brief["source"] }) {
  if (source !== "editor_submitted") return null;
  return (
    <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
      Self-submitted
    </Badge>
  );
}

function Board({ base, catalog, reloadCatalog, options }: BoardProps) {
  const [filters, setFilters] = useState<Filters>(initialBriefFilters);
  const [creating, setCreating] = useState(false);
  const [selected, select] = useState<number | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<Brief["status"]>>(() => new Set());
  const [version, refresh] = useState(0);
  const [notice, notify] = useState("");
  const list = useResource<{ briefs: Brief[] }>(listUrl(base, filters, !!catalog));
  const active = Object.values(filters).filter(Boolean).length;
  const filtered = active > 0;
  const editors = new Map(catalog?.editors.map((e) => [e.id, e.display_name]));
  const avatars = new Map(catalog?.editors.map((e) => [e.id, e.avatar_url]));
  const productList = catalog?.products ?? options?.data?.products;
  const products = new Map(productList?.map((p) => [p.id, p.name]));

  function change(next: Filters) {
    setFilters(next);
    select(null);
    notify("");
  }

  function filter(key: keyof Filters, label: string, options: React.ReactNode) {
    return (
      <NativeSelect
        aria-label={`Filter by ${label.toLowerCase()}`}
        wrapperClassName="w-full"
        className={compactSelect}
        value={filters[key] ?? ""}
        onChange={(event) => change({ ...filters, [key]: event.target.value })}
      >
        <option value="">All {key === "status" ? "statuses" : `${label.toLowerCase()}s`}</option>
        {options}
      </NativeSelect>
    );
  }

  function reload(message = "") {
    notify(message);
    refresh((n) => n + 1);
    list.reload();
  }

  function toggleGroup(status: Brief["status"]) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  }

  const allBriefs = list.data?.briefs ?? [];
  const grouped = statusOrder
    .map((status) => ({
      status,
      items: allBriefs.filter((brief) => brief.status === status),
    }))
    .filter((group) => group.items.length > 0);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <h1 className="text-2xl font-semibold tracking-tight">
            {catalog ? "Submissions" : "My Submissions"}
          </h1>
          {list.data && (
            <span className="text-sm text-muted-foreground tabular-nums">
              {allBriefs.length} {allBriefs.length === 1 ? "submission" : "submissions"}
            </span>
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <FilterPopover label="Filter submissions" active={active}>
            {(close) => (
              <div className="flex flex-col gap-2">
                {filter("status", "Status", <Options items={statuses} />)}
                {catalog && filter("editor_id", "Editor", <EditorOptions editors={catalog.editors} />)}
                {catalog && filter("product_id", "Product", <ProductOptions products={catalog.products} />)}
                {filter("role", "Role", <Options items={roles} />)}
                {filtered && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      change({});
                      close();
                    }}
                  >
                    Clear
                  </Button>
                )}
              </div>
            )}
          </FilterPopover>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              reloadCatalog?.();
              options?.reload();
              reload();
            }}
          >
            <RefreshCw aria-hidden size={14} />
            Refresh
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setCreating(true);
              select(null);
              notify("");
            }}
          >
            <Plus aria-hidden size={15} />
            {catalog ? "Assign submission" : "Submit video"}
          </Button>
        </div>
      </header>

      {notice && (
        <p role="status" className="text-sm font-medium text-primary">
          {notice}
        </p>
      )}
      {list.notice}
      {options?.error && options.notice}

      {list.data && !allBriefs.length && (
        <div className="rounded-2xl border border-dashed border-border bg-muted/15 py-12 text-center text-sm text-muted-foreground">
          {filtered
            ? "No submissions match these filters."
            : catalog
              ? "Assign a submission to kick off editing work."
              : "No submissions yet. Submit a video, or wait for an assignment."}
        </div>
      )}

      {grouped.length > 0 && (
        <div className="flex flex-col gap-5">
          {grouped.map(({ status, items }) => {
            const collapsed = collapsedGroups.has(status);
            return (
              <section key={status} aria-label={statuses[status]}>
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroup(status)}
                  className="mb-1.5 flex w-full cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-left text-sm font-semibold text-foreground outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {collapsed ? (
                    <ChevronRight aria-hidden size={15} className="text-muted-foreground" />
                  ) : (
                    <ChevronDown aria-hidden size={15} className="text-muted-foreground" />
                  )}
                  <span>{statuses[status]}</span>
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums text-muted-foreground">
                    {items.length}
                  </span>
                </button>

                {!collapsed && (
                  <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    {items.map((brief) => {
                      const open = selected === brief.id;
                      const overdue = isOverdue(brief);
                      const actionable = actions(brief.status, !!catalog).some((a) => a !== "cancel");
                      const editorName = editors.get(brief.editor_id) ?? `Editor #${brief.editor_id}`;
                      const productName = products.get(brief.product_id);
                      return (
                        <li key={brief.id}>
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => {
                              select(open ? null : brief.id);
                              notify("");
                            }}
                            className={cn(
                              "flex w-full cursor-pointer flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-left text-sm outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:flex-nowrap",
                              open && "bg-muted/30",
                            )}
                          >
                            <StatusGlyph status={brief.status} />
                            <span className="min-w-0 flex-1 basis-52 wrap-anywhere">
                              <span className="flex items-center gap-2">
                                <span className="truncate font-medium text-foreground">{brief.title}</span>
                                <SelfSubmitted source={brief.source} />
                              </span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {productName && `${productName} · `}
                                {roles[brief.role]}
                                {brief.status === "waiting_for_review" && " · Turnaround clock paused"}
                              </span>
                            </span>
                            {catalog && (
                              <span className="flex w-36 shrink-0 items-center gap-2 text-xs text-muted-foreground">
                                <InitialsAvatar name={editorName} url={avatars.get(brief.editor_id)} size="sm" />
                                <span className="truncate">{editorName}</span>
                              </span>
                            )}
                            <span
                              className={cn(
                                "w-24 shrink-0 text-xs tabular-nums md:text-right",
                                overdue ? "font-medium text-destructive" : "text-muted-foreground",
                              )}
                              title={brief.due_at ? formatDate(brief.due_at) : undefined}
                            >
                              {brief.due_at ? formatShortDue(brief.due_at) : "No due date"}
                            </span>
                            <span className="flex w-32 shrink-0 justify-start md:justify-end">
                              <Badge className={cn("font-medium", StatusBadgeTone(brief.status, actionable))}>
                                {statuses[brief.status]}
                              </Badge>
                            </span>
                            <ChevronRight
                              aria-hidden
                              size={15}
                              className={cn(
                                "ml-auto shrink-0 text-muted-foreground transition-transform md:ml-0",
                                open && "rotate-90",
                              )}
                            />
                          </button>
                          {open && (
                            <BriefDetail
                              key={version}
                              url={`${base}/briefs/${brief.id}`}
                              manager={!!catalog}
                              onSave={() => reload("Submission updated.")}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}

      {catalog ? (
        <ModalDialog
          open={creating}
          onOpenChange={setCreating}
          title="New assignment"
          description="Editor, product, and role can’t be changed after assignment."
          className="max-w-lg"
        >
          <BriefForm
            catalog={catalog}
            url={`${base}/briefs`}
            onClose={() => setCreating(false)}
            onSave={() => {
              setCreating(false);
              change({});
              reload("Submission assigned.");
            }}
          />
        </ModalDialog>
      ) : (
        <ModalDialog
          open={creating}
          onOpenChange={setCreating}
          title="Submit video"
          description="Send a finished video straight to review."
          className="max-w-lg"
        >
          {options.data ? (
            <SubmitVideoForm
              url={`${base}/briefs/submit`}
              products={options.data.products}
              onClose={() => setCreating(false)}
              onSave={() => {
                setCreating(false);
                change({});
                setCollapsedGroups((groups) => {
                  const next = new Set(groups);
                  next.delete("waiting_for_review");
                  return next;
                });
                reload("Video submitted for review.");
              }}
            />
          ) : (
            options.notice
          )}
        </ModalDialog>
      )}
    </div>
  );
}

function ExternalLink({ url, label }: { url: string; label: string }) {
  if (linkError(url)) return <span>Invalid link</span>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="font-medium text-primary underline underline-offset-4"
    >
      {label} ↗
    </a>
  );
}

export function BriefDetail({ url, manager, onSave }: { url: string; manager: boolean; onSave: () => void }) {
  const { data, notice } = useResource<Detail>(url);
  const [editing, edit] = useState(false);
  if (!data) return <div className="border-t bg-muted/20 p-4">{notice}</div>;
  const { brief, revisions } = data;
  const selfSubmitted = brief.source === "editor_submitted";
  const available = actions(brief.status, manager);
  return (
    <div className="flex flex-col gap-4 border-t border-border bg-muted/20 px-4 py-4 text-sm wrap-anywhere sm:px-6">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
        <strong className="text-foreground">{statuses[brief.status]}</strong>
        <SelfSubmitted source={brief.source} />
        <span>
          {selfSubmitted ? "Submitted" : "Assigned"} {formatDate(brief.assigned_at)}
        </span>
        {brief.due_at && <span>Due {formatDate(brief.due_at)}</span>}
        {brief.brief_url && <ExternalLink url={brief.brief_url} label="Open reference" />}
        {brief.drive_url && <ExternalLink url={brief.drive_url} label="Open submitted video" />}
      </div>
      {brief.notes && <p className="whitespace-pre-wrap text-foreground/90">{brief.notes}</p>}
      {brief.status === "waiting_for_review" && (
        <p className="text-xs text-amber-800">Turnaround clock paused until review is complete.</p>
      )}
      {revisions.length > 0 && (
        <section>
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Revision history
          </h2>
          <ol className="mt-2.5 space-y-3 border-l-2 border-border pl-4">
            {revisions.map((round) => (
              <li key={round.id} className="text-sm">
                <p className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">Round {round.round_number}</span> · Requested{" "}
                  {formatDate(round.requested_at)}
                  {round.submitted_at && ` · Submitted ${formatDate(round.submitted_at)}`}
                </p>
                <p className="my-1 whitespace-pre-wrap">{round.feedback || "No feedback provided."}</p>
                {round.drive_url && (
                  <ExternalLink url={round.drive_url} label={`Open round ${round.round_number}`} />
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      {manager && editing ? (
        <BriefForm brief={brief} url={url} onClose={() => edit(false)} onSave={onSave} />
      ) : (
        available.length > 0 && (
          <Workflow available={available} url={url} onEdit={() => edit(true)} onSave={onSave} />
        )
      )}
    </div>
  );
}
