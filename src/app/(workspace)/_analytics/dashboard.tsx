"use client";
import { FeedbackProvider } from "../_feedback/tags";
import { useCallback, useState } from "react";
import Link from "next/link";
import { useSearchParams, usePathname } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { FilterPopover } from "@/components/filter-popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from "@/components/ui/empty";
import type { Scoreboard } from "@/lib/analytics/payloads";
import { StreamedCacheSeeder } from "../_cache/stream-seeder";
import { workspaceCache } from "../_cache/swr-cache";
import { filters, filterError, roles, money, value, type Product } from "./model";
import { shownBoard, withBoard } from "../_leaderboard/model";
import { formatRangeCaption } from "../_overview/model";
import { useData } from "./use-data";
import { EditorCard, Videos, Metrics } from "./results";
/**
 * The URL query for a Filters submission. `tab`, `back` and `show` are
 * screen state: `filters()` keeps them out of the API request.
 */
export function filterSearch(
  form: Iterable<[string, FormDataEntryValue]>,
  { current, path }: { current: Pick<URLSearchParams, "get">; path: string },
) {
  const params = new URLSearchParams();
  for (const [key, entry] of form) {
    if (entry) params.set(key, String(entry));
  }
  if (path === "/leaderboard") params.set("tab", "financial");
  if (current.get("back") === "leaderboard") params.set("back", "leaderboard");
  return withBoard(params, shownBoard(current));
}

function Filters({
  query,
  products,
  onApply,
}: {
  query: URLSearchParams;
  products: Product[];
  onApply: () => void;
}) {
  const path = usePathname();
  const current = useSearchParams();
  const [selected, setSelected] = useState(query.get("product_id") ?? "");
  const select =
    "h-8 w-full rounded-lg border bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <form
      className="grid grid-cols-2 items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const params = filterSearch(new FormData(event.currentTarget), { current, path });
        window.history.pushState(null, "", path + "?" + params);
        onApply();
      }}
    >
      {["from", "to"].map((key) => (
        <Field key={key}>
          <FieldLabel htmlFor={key}>{key === "from" ? "From" : "To"}</FieldLabel>
          <Input
            className="min-w-0"
            type="date"
            required
            id={key}
            name={key}
            defaultValue={query.get(key)!}
          />
        </Field>
      ))}
      <Field className="col-span-2">
        <FieldLabel htmlFor="product">Product</FieldLabel>
        <select
          className={select}
          name="product_id"
          id="product"
          value={selected}
          onChange={(event) => setSelected(event.target.value)}
        >
          <option value="">All products</option>
          {selected && !products.some((p) => String(p.id) === selected) && (
            <option value={selected}>Product #{selected}</option>
          )}
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {!p.is_active && " (archived)"}
            </option>
          ))}
        </select>
      </Field>
      <Field className="col-span-2">
        <FieldLabel htmlFor="role">Role</FieldLabel>
        <select className={select} name="role" id="role" defaultValue={query.get("role") ?? ""}>
          <option value="">All roles</option>
          {Object.entries(roles).map(([k, v]) => (
            <option value={k} key={k}>
              {v}
            </option>
          ))}
        </select>
      </Field>
      <Button type="submit" className="col-span-2">
        Apply filters
      </Button>
    </form>
  );
}

/** Dates count once; product and role count each. */
function activeFilters(query: URLSearchParams, today: string) {
  const standard = filters(new URLSearchParams(), today);
  const dates = ["from", "to"].some((key) => query.get(key) !== standard.get(key));
  return Number(dates) + Number(query.has("product_id")) + Number(query.has("role"));
}

export function Dashboard({
  workspace,
  editorId,
  today,
  initialScoreboardPromise,
  initialScoreboardUrl,
}: {
  workspace: number;
  editorId?: string;
  today: string;
  initialScoreboardPromise?: Promise<Scoreboard | null> | null;
  initialScoreboardUrl?: string;
}) {
  const params = useSearchParams();
  const query = filters(params, today);
  const issue = filterError(query);
  // Carried on every link so the leaderboard keeps the table it was showing.
  const shown = shownBoard(params);
  const linkQuery = withBoard(query, shown);
  const suffix = "?" + linkQuery;
  const fromOverview = params.get("back") === "overview";
  const overviewQuery = new URLSearchParams();
  for (const key of ["range", "from", "to", "product_id"]) {
    const val = params.get(key);
    if (val) overviewQuery.set(key, val);
  }
  const overviewHref = "/" + (overviewQuery.size ? "?" + overviewQuery.toString() : "");
  const financialQuery = new URLSearchParams(linkQuery);
  financialQuery.set("tab", "financial");
  const boardQuery = new URLSearchParams(linkQuery);
  boardQuery.delete("product_id");
  const backHref =
    "/leaderboard?" + (params.get("back") === "leaderboard" ? boardQuery : financialQuery);
  const reportPath = issue ? null : (editorId ? "/editors/" + editorId + "/performance" : "/scoreboard") + "?" + query;
  const currentUrl = reportPath ? "/api/workspaces/" + workspace + reportPath : null;
  const [streamedScoreboard, setStreamedScoreboard] = useState<{ url: string; scoreboard: Scoreboard } | null>(null);
  const handleStreamedScoreboard = useCallback(
    (scoreboard: Scoreboard) => {
      if (!initialScoreboardUrl) return;
      const scope = workspaceCache.resolveScope(workspace);
      workspaceCache.seedIfAbsent(scope, initialScoreboardUrl, { scoreboard });
      setStreamedScoreboard((prev) => (prev?.url === initialScoreboardUrl ? prev : { url: initialScoreboardUrl, scoreboard }));
    },
    [workspace, initialScoreboardUrl],
  );
  const { meta, result, retry } = useData(workspace, reportPath);
  const data = result?.data;
  const board =
    data && "scoreboard" in data
      ? data.scoreboard
      : !editorId && streamedScoreboard && streamedScoreboard.url === currentUrl
        ? streamedScoreboard.scoreboard
        : null;
  const detail = data && "performance" in data ? data.performance : null;
  const report = board ?? detail;
  const totals = board?.team_totals;
  const currency = report?.currency ?? null;
  const context = { currency, role: report?.role ?? null, suffix, status: meta?.data?.status };
  return (
    <div className="mx-auto flex max-w-[1440px] flex-col gap-6">
      {!editorId && (
        <StreamedCacheSeeder promise={initialScoreboardPromise} onData={handleStreamedScoreboard} />
      )}
      {editorId ? (
        <header className="flex flex-col gap-2">
          {fromOverview ? (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <Link href={overviewHref} className="flex items-center gap-1 text-primary hover:underline">
                <ArrowLeft size={15} />
                Overview
              </Link>
              <span className="text-muted-foreground" aria-hidden="true">
                ·
              </span>
              <Link href={backHref} className="text-muted-foreground hover:text-foreground hover:underline">
                Leaderboard
              </Link>
            </div>
          ) : (
            <Link href={backHref} className="flex items-center gap-1 text-sm text-primary hover:underline">
              <ArrowLeft size={15} />
              Leaderboard
            </Link>
          )}
          <h1 className="text-2xl font-semibold tracking-tight">Editor performance</h1>
        </header>
      ) : (
        <h2 className="text-lg font-semibold">Financials</h2>
      )}
      <div className="flex flex-wrap items-center justify-end gap-3">
        {!issue && (
          <p className="mr-auto text-sm text-muted-foreground">
            {formatRangeCaption(query.get("from")!, query.get("to")!)}
          </p>
        )}
        <FilterPopover label="Filter performance" active={activeFilters(query, today)}>
          {(close) => (
            <Filters
              key={query.toString()}
              query={query}
              products={meta?.data?.products ?? []}
              onApply={close}
            />
          )}
        </FilterPopover>
      </div>
      {meta?.error && (
        <p role="alert" className="text-sm">
          {meta.error}{" "}
          <Button variant="link" onClick={retry}>
            Retry
          </Button>
        </p>
      )}
      {issue ? (
        <p role="alert" className="text-destructive">
          {issue}
        </p>
      ) : result?.error ? (
        <div role="alert">
          {result.error}{" "}
          <Button variant="outline" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : !report ? (
        <p role="status">Loading performance…</p>
      ) : (
        <>
          {totals && (
            <section aria-label="Team totals" className="rounded-xl border bg-card p-5">
              <Metrics
                large
                items={[
                  ["Spend", money(totals.spend, currency)],
                  ["Revenue", money(totals.purchase_value, currency)],
                  ["ROAS", value(totals.roas, "×")],
                  ["Purchases", value(totals.purchases)],
                  ["CPA", money(totals.cpa, currency)],
                ]}
              />
            </section>
          )}
          {board && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-semibold">
                Editors <span className="text-muted-foreground">{board.editors.length}</span>
              </h2>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            Vayu calculates creative, operations, output volume and overall scores out of 100.
          </p>
          {board &&
            (board.editors.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>No matching editors</EmptyTitle>
                  <EmptyDescription>
                    Try a different period, product or role, or connect an ad to an editor.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                {totals?.ads_count === 0 && (
                  <p>No linked ads in this period. Try a wider range or another product.</p>
                )}
                {board.editors.map((editor) => (
                  <EditorCard key={editor.editor_id} editor={editor} context={context} />
                ))}
              </>
            ))}
          {detail && (
            <FeedbackProvider workspace={workspace} editorId={detail.editor.editor_id}>
              <EditorCard editor={detail.editor} context={context} detail />
              <Videos units={detail.units} />
            </FeedbackProvider>
          )}
        </>
      )}
    </div>
  );
}
