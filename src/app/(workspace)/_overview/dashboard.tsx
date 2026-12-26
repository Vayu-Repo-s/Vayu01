"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  use,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Wallet, Banknote, TrendingUp, ShoppingBag, AlertCircle, CheckCircle2, ClipboardCheck, Film, Link2Off } from "lucide-react";
import {
  ArrowRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  PlayIcon,
  TrendIcon,
} from "@/components/analytics-dashboard/icons";
import { Avatar, Segmented, Sparkline } from "@/components/analytics-dashboard/ui";
import { workspaceAvatar } from "../_manage/avatar";
import { NativeSelect } from "../_manage/native-select";
import { FilterPopover } from "@/components/filter-popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import "@/components/block/analytics-dashboard.css";
import { DashboardButton } from "@/components/block/dashboard-shell";
import { cn } from "@/lib/utils";
import type { EditorSpendSummary } from "@/lib/validation/editor-spend";
import { EditorSpendCard } from "./editor-spend-card";
import {
  bucketChartSeries,
  buildCreativeUnits,
  buildDailySeries,
  buildNeedsAttention,
  buildOverviewSearch,
  computePeriodTotals,
  formatRangeCaption,
  money,
  pctDelta,
  presetDates,
  resolveOverviewSelection,
  resolvePeriodCurrency,
  roles,
  selectTopEditors,
  sortCreatives,
  value,
  winRateLabel,
  type AttentionItem,
  type ChartBucket,
  type ClientScoreboard,
  type CreativeTab,
  type DailyMetricRow,
  type OverviewCatalog,
  type OverviewCreativeUnit,
  type OverviewEditorRollup,
  type OverviewSelection,
  type RangePreset,
} from "./model";
import { useOverviewData } from "./use-overview";

const RANGE_OPTIONS = [
  { id: "today", label: "Today" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "custom", label: "Custom" },
] as const;

const filterSelect = "h-9 w-full rounded-lg border bg-background px-2 text-sm";

const CREATIVE_TAB_OPTIONS = [
  { id: "top", label: "Top Performing" },
  { id: "recent", label: "Recently Launched" },
  { id: "underperforming", label: "Underperforming" },
] as const;

function compactAxisMoney(amount: number, currency: string | null): string {
  if (!Number.isFinite(amount)) return "0";
  if (amount === 0) return "0";
  const compact = new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(amount);
  return currency ? `${currency} ${compact}` : compact;
}

function niceAxisCeil(maxValue: number): number {
  if (maxValue <= 0) return 100;
  const magnitude = 10 ** Math.floor(Math.log10(maxValue));
  const normalized = maxValue / magnitude;
  const step = normalized <= 1.5 ? 0.25 : normalized <= 3 ? 0.5 : normalized <= 6 ? 1 : 2;
  return Math.ceil(maxValue / (step * magnitude)) * step * magnitude;
}

function formatShortDate(isoOrTimestamp: string): string {
  const parsed = Date.parse(
    /^\d{4}-\d{2}-\d{2}$/.test(isoOrTimestamp) ? `${isoOrTimestamp}T00:00:00Z` : isoOrTimestamp,
  );
  if (!Number.isFinite(parsed)) return isoOrTimestamp;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(parsed));
}

function creativeLaunchLabel(unit: OverviewCreativeUnit): string {
  if (unit.launchedAt) {
    return `Launched ${formatShortDate(unit.launchedAt)}`;
  }
  if (unit.firstDeliveryDate > unit.observedWindowStart) {
    return `First delivery ${formatShortDate(unit.firstDeliveryDate)}`;
  }
  return `Active · Last ${formatShortDate(unit.lastDeliveryDate)}`;
}

export type OverviewData = {
  catalog: OverviewCatalog;
  scoreboard: ClientScoreboard;
  metrics: readonly DailyMetricRow[];
};

export type OverviewViewProps = {
  workspaceId: number;
  selection: OverviewSelection;
  products: OverviewCatalog["products"];
  /** Null while loading or after a failure; `fallback` is shown instead. */
  data: OverviewData | null;
  /** Owner/Admin-only last-30-days editor spend summary from the server RPC. */
  editorSpend?: EditorSpendSummary | null;
  editorSpendPromise?: Promise<EditorSpendSummary | null> | null;
  fallback?: ReactNode;
  nowMs: number;
  onSelectPreset: (preset: RangePreset) => void;
  onApplyCustomDates: (from: string, to: string) => void;
  onSelectProduct: (productId: number | null) => void;
};

function resolveCurrencies(selection: OverviewSelection, { catalog, scoreboard, metrics }: OverviewData) {
  let matchedAdIds: Set<number>;
  if (selection.productId === null) {
    matchedAdIds = new Set(catalog.ads.map((ad) => ad.id));
  } else {
    matchedAdIds = new Set<number>();
    for (const row of catalog.assignments) {
      if (row.product_id === selection.productId && row.ad_id !== null) {
        matchedAdIds.add(row.ad_id);
      }
    }
  }

  const resolve = (from: string, to: string) =>
    resolvePeriodCurrency({
      matchedAdIds,
      ads: catalog.ads,
      campaigns: catalog.campaigns,
      connections: catalog.connections,
      metrics,
      from,
      to,
    });
  const current = resolve(selection.from, selection.to);
  const previous = resolve(selection.prevFrom, selection.prevTo);
  const currency = current.kind === "ok" ? (current.currency ?? scoreboard.currency) : null;
  const canComparePrev =
    current.kind === "ok" &&
    previous.kind === "ok" &&
    (previous.currency === null || currency === null || previous.currency === currency);

  return { matchedAdIds, current, currency, canComparePrev };
}

/**
 * The header stays mounted across loading, error and ready states, so the
 * filter popover stays open and keeps focus while a new period loads.
 */
export function OverviewView({
  workspaceId,
  selection,
  products,
  data,
  editorSpend = null,
  editorSpendPromise = null,
  fallback,
  nowMs,
  onSelectPreset,
  onApplyCustomDates,
  onSelectProduct,
}: OverviewViewProps) {
  const [playingCreative, setPlayingCreative] = useState<OverviewCreativeUnit | null>(null);
  const currencies = useMemo(
    () => (data ? resolveCurrencies(selection, data) : null),
    [selection, data],
  );

  let body = fallback;
  if (data && currencies) {
    body =
      currencies.current.kind === "error" ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] bg-red-500/8 px-5 py-4 text-sm text-red-700 ring-1 ring-red-500/20"
        >
          <span className="flex items-center gap-2">
            <AlertCircle className="size-4 shrink-0" aria-hidden />
            {currencies.current.message}
          </span>
          <DashboardButton
            variant="secondary"
            size="sm"
            onClick={() => onSelectProduct(data.catalog.products[0]?.id ?? null)}
          >
            Filter by product
          </DashboardButton>
        </div>
      ) : (
        <OverviewBody
          workspaceId={workspaceId}
          selection={selection}
          data={data}
          editorSpend={editorSpend}
          editorSpendPromise={editorSpendPromise}
          matchedAdIds={currencies.matchedAdIds}
          currency={currencies.currency}
          canComparePrev={currencies.canComparePrev}
          nowMs={nowMs}
          onPlayCreative={setPlayingCreative}
        />
      );
  }

  return (
    <div className="obsidian-analytics-dashboard" data-embedded="true" data-variant="fill">
      <div className="page-content">
        <OverviewHeader
          selection={selection}
          products={products}
          currency={currencies?.currency ?? null}
          onSelectPreset={onSelectPreset}
          onApplyCustomDates={onApplyCustomDates}
          onSelectProduct={onSelectProduct}
        />
        {body}
      </div>

      {playingCreative && playingCreative.videoUrl && (
        <VideoPreviewModal
          creative={playingCreative}
          onClose={() => setPlayingCreative(null)}
        />
      )}
    </div>
  );
}

function StreamedEditorSpendCard({
  promise,
}: {
  promise: Promise<EditorSpendSummary | null>;
}) {
  const summary = use(promise);
  return summary ? <EditorSpendCard summary={summary} /> : null;
}

function OverviewBody({
  workspaceId,
  selection,
  data: { catalog, scoreboard, metrics },
  editorSpend,
  editorSpendPromise,
  matchedAdIds,
  currency,
  canComparePrev,
  nowMs,
  onPlayCreative,
}: {
  workspaceId: number;
  selection: OverviewSelection;
  data: OverviewData;
  editorSpend: EditorSpendSummary | null;
  editorSpendPromise?: Promise<EditorSpendSummary | null> | null;
  matchedAdIds: ReadonlySet<number>;
  currency: string | null;
  canComparePrev: boolean;
  nowMs: number;
  onPlayCreative: (unit: OverviewCreativeUnit) => void;
}) {
  const uid = useId();
  const [creativeTab, setCreativeTab] = useState<CreativeTab>("top");

  const currentTotals = useMemo(
    () =>
      computePeriodTotals({
        matchedAdIds,
        metrics,
        from: selection.from,
        to: selection.to,
      }),
    [matchedAdIds, metrics, selection.from, selection.to],
  );

  const previousTotals = useMemo(
    () =>
      canComparePrev
        ? computePeriodTotals({
            matchedAdIds,
            metrics,
            from: selection.prevFrom,
            to: selection.prevTo,
          })
        : null,
    [canComparePrev, matchedAdIds, metrics, selection.prevFrom, selection.prevTo],
  );

  const dailySeries = useMemo(
    () =>
      buildDailySeries({
        matchedAdIds,
        metrics,
        from: selection.from,
        to: selection.to,
      }),
    [matchedAdIds, metrics, selection.from, selection.to],
  );

  const chartBuckets = useMemo(() => bucketChartSeries(dailySeries), [dailySeries]);

  const allCreativeUnits = useMemo(
    () =>
      buildCreativeUnits({
        workspaceId,
        matchedAdIds,
        productId: selection.productId,
        settings: catalog.settings,
        products: catalog.products,
        editors: catalog.editors,
        ads: catalog.ads,
        assignments: catalog.assignments,
        metrics,
        from: selection.from,
        to: selection.to,
        observedWindowStart: selection.prevFrom,
      }),
    [
      workspaceId,
      matchedAdIds,
      selection.productId,
      selection.from,
      selection.to,
      selection.prevFrom,
      catalog.settings,
      catalog.products,
      catalog.editors,
      catalog.ads,
      catalog.assignments,
      metrics,
    ],
  );

  const visibleCreatives = useMemo(
    () => sortCreatives(allCreativeUnits, creativeTab),
    [allCreativeUnits, creativeTab],
  );

  const topEditors = useMemo(() => selectTopEditors(scoreboard.editors, 5), [scoreboard.editors]);

  const attentionItems = useMemo(
    () =>
      buildNeedsAttention({
        openBriefs: catalog.openBriefs,
        editors: catalog.editors,
        ads: catalog.ads,
        assignments: catalog.assignments,
        metrics,
        from: selection.from,
        to: selection.to,
        productId: selection.productId,
        currency,
        nowMs,
      }),
    [
      catalog.openBriefs,
      catalog.editors,
      catalog.ads,
      catalog.assignments,
      metrics,
      selection.from,
      selection.to,
      selection.productId,
      currency,
      nowMs,
    ],
  );

  const filterParams = new URLSearchParams({
    from: selection.from,
    to: selection.to,
  });
  if (selection.productId !== null) {
    filterParams.set("product_id", String(selection.productId));
  }
  const scoreboardHref = `/leaderboard?tab=financial&${filterParams.toString()}`;

  const backParams = new URLSearchParams(filterParams);
  backParams.set("back", "overview");
  backParams.set("range", selection.preset);
  const editorHrefPrefix = `?${backParams.toString()}`;

  const spendDelta = pctDelta(currentTotals.spend, previousTotals?.spend ?? null);
  const revenueDelta = pctDelta(currentTotals.revenue, previousTotals?.revenue ?? null);
  const roasDelta = pctDelta(currentTotals.roas, previousTotals?.roas ?? null);
  const purchasesDelta = pctDelta(currentTotals.purchases, previousTotals?.purchases ?? null);

  return (
    <>
        <ul className="stats" aria-label="Business performance metrics">
          <KpiStatCard
            index={0}
            rangeKey={`${selection.from}:${selection.to}:${selection.productId ?? "all"}`}
            label="Ad Spend"
            icon="spend"
            valueText={money(currentTotals.spend, currency)}
            delta={spendDelta}
            deltaTone="neutral"
            spark={dailySeries.map((d) => d.spend)}
          />
          <KpiStatCard
            index={1}
            rangeKey={`${selection.from}:${selection.to}:${selection.productId ?? "all"}`}
            label="Revenue"
            icon="revenue"
            valueText={money(currentTotals.revenue, currency)}
            delta={revenueDelta}
            deltaTone="directional"
            spark={dailySeries.map((d) => d.revenue)}
          />
          <KpiStatCard
            index={2}
            rangeKey={`${selection.from}:${selection.to}:${selection.productId ?? "all"}`}
            label="ROAS"
            icon="roas"
            valueText={value(currentTotals.roas, "×")}
            delta={roasDelta}
            deltaTone="directional"
            spark={dailySeries.map((d) => d.roas ?? 0)}
          />
          <KpiStatCard
            index={3}
            rangeKey={`${selection.from}:${selection.to}:${selection.productId ?? "all"}`}
            label="Purchases"
            icon="purchases"
            valueText={value(currentTotals.purchases)}
            secondaryText={`CPA ${money(currentTotals.cpa, currency)}`}
            delta={purchasesDelta}
            deltaTone="directional"
            spark={dailySeries.map((d) => d.purchases)}
          />
        </ul>

        {editorSpend ? (
          <EditorSpendCard summary={editorSpend} />
        ) : editorSpendPromise ? (
          <Suspense fallback={null}>
            <StreamedEditorSpendCard promise={editorSpendPromise} />
          </Suspense>
        ) : null}

        <div className="overview-grid">
          <section
            className="card enter"
            style={{ "--i": 3 }}
            aria-labelledby={`${uid}-rev-spend`}
          >
            <header className="card-head">
              <h2 id={`${uid}-rev-spend`} className="card-title">
                Revenue vs Ad Spend
              </h2>
              <ul className="legend" aria-label="Series">
                <li>
                  <i style={{ "--c": "var(--chart-1)" }} aria-hidden="true" />
                  Revenue
                </li>
                <li>
                  <i style={{ "--c": "#f7c5b4" }} aria-hidden="true" />
                  Ad Spend
                </li>
              </ul>
            </header>
            <RevenueVsSpendChart
              buckets={chartBuckets}
              currency={currency}
              hasDelivery={currentTotals.adsWithDelivery > 0}
            />
          </section>

          <section
            className="card enter"
            style={{ "--i": 3.5 }}
            aria-labelledby={`${uid}-top-editors`}
          >
            <header className="card-head">
              <h2 id={`${uid}-top-editors`} className="card-title">
                Top editors
              </h2>
              <Link href={scoreboardHref} className="link-more">
                Financials
                <ArrowRightIcon size={14} />
              </Link>
            </header>
            <TopEditorsPanel
              workspaceId={workspaceId}
              ranked={topEditors.ranked}
              lowData={topEditors.lowData}
              editorHrefPrefix={editorHrefPrefix}
              scoreboardHref={scoreboardHref}
            />
          </section>
        </div>

        <section
          className="block enter"
          style={{ "--i": 4.2 }}
          aria-labelledby={`${uid}-creatives`}
        >
          <CreativesGallery
            headingId={`${uid}-creatives`}
            tab={creativeTab}
            onTabChange={setCreativeTab}
            totalCount={allCreativeUnits.length}
            creatives={visibleCreatives}
            currency={currency}
            editorHrefPrefix={editorHrefPrefix}
            onPlayCreative={onPlayCreative}
          />
        </section>

        <section
          className="block enter"
          style={{ "--i": 4.8 }}
          aria-labelledby={`${uid}-attention`}
        >
          <div className="block-head">
            <h2 id={`${uid}-attention`} className="block-title">
              Needs attention
            </h2>
          </div>
          <NeedsAttentionList items={attentionItems} />
        </section>
    </>
  );
}

function OverviewHeader({
  selection,
  products,
  currency,
  onSelectPreset,
  onApplyCustomDates,
  onSelectProduct,
}: {
  selection: OverviewSelection;
  products: OverviewCatalog["products"];
  currency: string | null;
  onSelectPreset: (preset: RangePreset) => void;
  onApplyCustomDates: (from: string, to: string) => void;
  onSelectProduct: (productId: number | null) => void;
}) {
  const caption = formatRangeCaption(selection.from, selection.to);
  const selectedProduct =
    selection.productId !== null
      ? products.find((p) => p.id === selection.productId)
      : undefined;

  const productOptions = useMemo(() => {
    const opts = [{ value: "all", label: "All products" }];
    if (
      selection.productId !== null &&
      !products.some((p) => p.id === selection.productId)
    ) {
      opts.push({
        value: String(selection.productId),
        label: `Product #${selection.productId}`,
      });
    }
    for (const p of products) {
      opts.push({
        value: String(p.id),
        label: p.is_active ? p.name : `${p.name} (archived)`,
      });
    }
    return opts;
  }, [products, selection.productId]);

  function handleCustomSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const nextFrom = String(form.get("from") ?? "").trim();
    const nextTo = String(form.get("to") ?? "").trim();
    if (nextFrom && nextTo) {
      onApplyCustomDates(nextFrom, nextTo);
    }
  }

  return (
    <div className="mb-4 flex flex-col gap-3">
      <header className="page-head enter" style={{ "--i": 1, marginBottom: 0 }}>
        <div className="page-head-text">
          <h1 className="page-title">Overview</h1>
          <p className="page-sub flex flex-wrap items-center gap-2">
            <span key={`${selection.from}:${selection.to}`} className="swap-in">
              {caption}
            </span>
            {selectedProduct && (
              <span className="tag">{selectedProduct.name}</span>
            )}
            {currency && <span className="tag">{currency}</span>}
          </p>
        </div>

        <div className="ml-auto flex items-center justify-end">
          <FilterPopover
            label="Filter overview"
            active={Number(selection.productId !== null) + Number(selection.preset !== "month")}
          >
            <div className="flex flex-col gap-4 text-sm">
              <label className="flex flex-col gap-1 text-xs font-medium">
                Product
                <NativeSelect
                  wrapperClassName="w-full"
                  className={filterSelect}
                  value={selection.productId === null ? "all" : String(selection.productId)}
                  onChange={(event) =>
                    onSelectProduct(event.target.value === "all" ? null : Number(event.target.value))
                  }
                >
                  {productOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium">
                Date range
                <NativeSelect
                  wrapperClassName="w-full"
                  className={filterSelect}
                  value={selection.preset}
                  onChange={(event) => {
                    const next = RANGE_OPTIONS.find((option) => option.id === event.target.value);
                    if (next) onSelectPreset(next.id);
                  }}
                >
                  {RANGE_OPTIONS.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              {selection.preset === "custom" && (
                <form
                  method="get"
                  onSubmit={handleCustomSubmit}
                  aria-label="Custom date range"
                  className="flex flex-col gap-3"
                >
                  {(["from", "to"] as const).map((key) => (
                    <label key={key} className="flex min-w-0 flex-col gap-1 text-xs font-medium">
                      {key === "from" ? "From" : "To"}
                      <Input
                        key={`${key}-${selection[key]}`}
                        className="min-w-0"
                        type="date"
                        name={key}
                        required
                        defaultValue={selection[key]}
                      />
                    </label>
                  ))}
                  <Button type="submit">
                    Apply range
                  </Button>
                </form>
              )}
            </div>
          </FilterPopover>
        </div>
      </header>
    </div>
  );
}

const KPI_ICONS = {
  spend: Wallet,
  revenue: Banknote,
  roas: TrendingUp,
  purchases: ShoppingBag,
} as const;

function KpiStatCard({
  index,
  rangeKey,
  label,
  icon,
  valueText,
  secondaryText,
  delta,
  deltaTone,
  spark,
}: {
  index: number;
  rangeKey: string;
  label: string;
  icon: keyof typeof KPI_ICONS;
  valueText: string;
  secondaryText?: string;
  delta: number | null;
  deltaTone: "neutral" | "directional";
  spark: readonly number[];
}) {
  const Icon = KPI_ICONS[icon];
  const hasDelta = delta !== null && Number.isFinite(delta);
  const deltaFormatted = hasDelta
    ? `${delta < 0 ? "\u2212" : "+"}${Math.abs(delta).toFixed(Math.abs(delta) % 1 === 0 ? 0 : 1)}%`
    : null;

  return (
    <li className="stat enter" style={{ "--i": 2 + index * 0.35 }}>
      <span className="stat-label">
        <Icon size={16} strokeWidth={1.7} className="stat-icon" />
        {label}
      </span>
      <div className="stat-row">
        <span className="stat-value">{valueText}</span>
        {deltaFormatted !== null && delta !== null && (
          <span
            className="delta"
            title="Change vs previous equivalent period"
            data-tone={deltaTone === "neutral" ? "neutral" : undefined}
            data-good={deltaTone === "directional" ? delta >= 0 : undefined}
          >
            <TrendIcon size={13} strokeWidth={2} down={delta < 0} />
            {deltaFormatted}
          </span>
        )}
      </div>
      {secondaryText && <p className="stat-secondary">{secondaryText}</p>}
      <div className="mt-auto pt-1">
        <Sparkline key={rangeKey} data={spark} tone="good" />
      </div>
    </li>
  );
}

function RevenueVsSpendChart({
  buckets,
  currency,
  hasDelivery,
}: {
  buckets: readonly ChartBucket[];
  currency: string | null;
  hasDelivery: boolean;
}) {
  if (!hasDelivery || buckets.length === 0) {
    return (
      <div className="empty" style={{ padding: "36px 20px" }}>
        <p className="empty-title">No ad delivery in this range</p>
        <p className="empty-sub">
          Import an Ads Manager CSV or sync your Meta connection to plot daily Revenue vs Ad Spend.
        </p>
        <Link href="/settings" className="btn press">
          Open Data &amp; Settings
        </Link>
      </div>
    );
  }

  const maxAmount = Math.max(0, ...buckets.flatMap((b) => [b.revenue, b.spend]));
  const ceil = niceAxisCeil(maxAmount);
  const summary = buckets
    .map(
      (b) =>
        `${b.rangeLabel}: revenue ${money(b.revenue, currency)}, spend ${money(b.spend, currency)}`,
    )
    .join("; ");

  return (
    <figure className="chart vayu-chart" role="img" aria-label={`Revenue vs Ad Spend: ${summary}`}>
      <div className="chart-grid" aria-hidden="true">
        {[1, 0.5, 0].map((fraction) => (
          <span
            key={fraction}
            data-value={compactAxisMoney(ceil * fraction, fraction === 1 ? currency : null)}
          />
        ))}
      </div>
      <ol
        className="chart-cols"
        style={{ "--cols": Math.max(1, buckets.length) }}
      >
        {buckets.map((bucket, index) => {
          const revPct = Math.min(100, Math.max(0, (bucket.revenue / ceil) * 100));
          const spendPct = Math.min(100, Math.max(0, (bucket.spend / ceil) * 100));
          const tip = `${bucket.rangeLabel} · Rev ${money(bucket.revenue, currency)} · Spend ${money(bucket.spend, currency)} · ROAS ${value(bucket.roas, "×")}`;
          return (
            <li key={bucket.key} className="chart-col" style={{ "--col": index }}>
              <div
                tabIndex={0}
                aria-label={tip}
                data-tip={tip}
                className="vayu-bar-pair has-tip tip-top"
              >
                <span
                  aria-hidden="true"
                  className="vayu-bar-col vayu-bar-revenue"
                  style={{ height: `${Math.max(revPct, bucket.revenue > 0 ? 2.5 : 0.8)}%` }}
                />
                <span
                  aria-hidden="true"
                  className="vayu-bar-col vayu-bar-spend"
                  style={{ height: `${Math.max(spendPct, bucket.spend > 0 ? 2.5 : 0.8)}%` }}
                />
              </div>
              <span className="chart-label" aria-hidden="true">
                {bucket.label}
              </span>
            </li>
          );
        })}
      </ol>
    </figure>
  );
}

function TopEditorsPanel({
  workspaceId,
  ranked,
  lowData,
  editorHrefPrefix,
  scoreboardHref,
}: {
  workspaceId: number;
  ranked: readonly OverviewEditorRollup[];
  lowData: readonly OverviewEditorRollup[];
  editorHrefPrefix: string;
  scoreboardHref: string;
}) {
  if (ranked.length === 0 && lowData.length === 0) {
    return (
      <div className="empty" style={{ padding: "36px 16px" }}>
        <p className="empty-title">No editors ranked yet</p>
        <p className="empty-sub">
          Create editor profiles and link ads to compare ROAS and win rates.
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <Link href="/editors" className="btn press">
            Add editors
          </Link>
          <Link href="/assign" className="btn press">
            Assign
          </Link>
        </div>
      </div>
    );
  }

  const maxRoas = Math.max(
    1,
    ...[...ranked, ...lowData].map((e) => e.editor_roas ?? 0),
  );

  function renderEditorRow(editor: OverviewEditorRollup, rowIndex: number, isLowDataRow: boolean) {
    const share =
      editor.overall_score !== null
        ? Math.min(1, Math.max(0.04, editor.overall_score / 100))
        : editor.editor_roas !== null
          ? Math.min(1, Math.max(0.04, editor.editor_roas / maxRoas))
          : 0;
    const avatarUrl = workspaceAvatar(editor.avatar_url, workspaceId);

    return (
      <li
        key={editor.editor_id}
        className="leader"
        style={{ "--row": rowIndex, "--c": "var(--accent)" }}
      >
        <Link
          href={`/editors/${editor.editor_id}${editorHrefPrefix}`}
          className="flex w-full items-center gap-3 rounded-xl px-1.5 py-1 transition-colors hover:bg-black/[0.04] focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          <Avatar src={avatarUrl} name={editor.display_name} size={32} />
          <div className="leader-main">
            <div className="leader-line">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="leader-name truncate font-medium">{editor.display_name}</span>
                {editor.level === "intern" && <span className="tag">Intern</span>}
                {(isLowDataRow || editor.is_low_data || editor.tier === "insufficient_data") && (
                  <span className="tag">Low Data</span>
                )}
              </span>
              <span className="leader-count shrink-0 font-semibold text-black/85">
                {value(editor.editor_roas, "×")} ROAS
              </span>
            </div>
            <div className="share" aria-hidden="true">
              <span className="share-fill" style={{ "--share": share }} />
            </div>
            <div className="leader-meta">
              <span className="text-xs text-black/60 tabular-nums">
                Win {winRateLabel(editor)}
              </span>
              <span className="leader-pct tabular-nums">
                Score {value(editor.overall_score)}
              </span>
            </div>
          </div>
        </Link>
      </li>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <ol className="leaders" style={{ gap: "8px" }}>
        {ranked.map((editor, idx) => renderEditorRow(editor, idx, false))}
        {lowData.map((editor, idx) => renderEditorRow(editor, ranked.length + idx, true))}
      </ol>
      <div className="flex items-center justify-between border-t border-black/[0.06] pt-2.5 text-xs text-black/50">
        <span>Weighted ROAS &amp; video-deduped Win Rate</span>
        <Link href={scoreboardHref} className="font-medium text-primary hover:underline">
          View financials →
        </Link>
      </div>
    </div>
  );
}

function CreativesGallery({
  headingId,
  tab,
  onTabChange,
  totalCount,
  creatives,
  currency,
  editorHrefPrefix,
  onPlayCreative,
}: {
  headingId: string;
  tab: CreativeTab;
  onTabChange: (next: CreativeTab) => void;
  totalCount: number;
  creatives: readonly OverviewCreativeUnit[];
  currency: string | null;
  editorHrefPrefix: string;
  onPlayCreative: (unit: OverviewCreativeUnit) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [canPrev, setCanPrev] = useState(false);
  const [canNext, setCanNext] = useState(false);

  const syncArrows = useCallback(() => {
    const el = trackRef.current;
    if (!el) {
      setCanPrev(false);
      setCanNext(false);
      return;
    }
    setCanPrev(el.scrollLeft > 4);
    setCanNext(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    el.scrollLeft = 0;
    syncArrows();
  }, [tab, creatives.length, syncArrows]);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    syncArrows();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncArrows);
    observer.observe(el);
    return () => observer.disconnect();
  }, [creatives.length, syncArrows]);

  function scrollByPage(direction: -1 | 1) {
    const el = trackRef.current;
    if (!el) return;
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const delta = Math.max(220, el.clientWidth * 0.82) * direction;
    el.scrollBy({ left: delta, behavior: reduced ? "auto" : "smooth" });
  }

  function handleTrackKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      scrollByPage(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      scrollByPage(1);
    }
  }

  return (
    <div>
      <div className="vayu-gallery-head">
        <div className="flex items-center gap-2">
          <h2 id={headingId} className="block-title" style={{ color: "rgb(24 24 27 / 0.82)", fontSize: "15.5px" }}>
            Creatives
          </h2>
          <span className="tag tabular-nums">{creatives.length}</span>
        </div>

        <div className="vayu-gallery-controls">
          <Segmented
            label="Creative view"
            options={CREATIVE_TAB_OPTIONS}
            value={tab}
            onChange={onTabChange}
          />
          <div className="vayu-gallery-arrows">
            <button
              type="button"
              className="vayu-arrow-btn press"
              aria-label="Previous creatives"
              disabled={!canPrev || creatives.length === 0}
              onClick={() => scrollByPage(-1)}
            >
              <ChevronLeftIcon size={16} />
            </button>
            <button
              type="button"
              className="vayu-arrow-btn press"
              aria-label="Next creatives"
              disabled={!canNext || creatives.length === 0}
              onClick={() => scrollByPage(1)}
            >
              <ChevronRightIcon size={16} />
            </button>
          </div>
        </div>
      </div>

      {creatives.length === 0 ? (
        <div className="empty" style={{ padding: "36px 20px" }}>
          <p className="empty-title">
            {tab === "underperforming" && totalCount > 0
              ? "No qualified underperforming creatives"
              : "No active creatives in this range"}
          </p>
          <p className="empty-sub">
            {tab === "underperforming" && totalCount > 0
              ? "Every qualified creative unit met its workspace target, or remaining ads are still in Testing / Low Spend."
              : "Try a wider date range, clear the product filter, or import recent ad delivery."}
          </p>
          {tab === "underperforming" && totalCount > 0 ? (
            <button
              type="button"
              className="btn press"
              onClick={() => onTabChange("top")}
            >
              Show top performing
            </button>
          ) : (
            <Link href="/assign" className="btn press">
              Assign
            </Link>
          )}
        </div>
      ) : (
        <div
          ref={trackRef}
          role="region"
          aria-label="Creative performance gallery"
          tabIndex={0}
          onScroll={syncArrows}
          onKeyDown={handleTrackKeyDown}
          className="vayu-gallery-track outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-2xl"
        >
          {creatives.map((unit) => {
            const primaryEditor = unit.editors[0];
            const cardHref = primaryEditor
              ? `/editors/${primaryEditor.editorId}${editorHrefPrefix}`
              : "/assign?filter=review";
            const shownEditors = unit.editors.slice(0, 3);
            const overflowEditors = Math.max(0, unit.editors.length - shownEditors.length);
            const editorsSummary = unit.editors
              .map((e) => `${e.displayName} (${e.roles.map((r) => roles[r]).join(", ")})`)
              .join(" · ");

            return (
              <article key={unit.unitKey} className="vayu-creative-card">
                <div className="vayu-creative-thumb">
                  <div className="absolute inset-0 grid place-items-center text-foreground/30">
                    <Film className="size-7" aria-hidden />
                  </div>
                  {unit.thumbnailUrl && (
                    // External Meta ad thumbnails use short-lived CDN URLs.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={unit.thumbnailUrl}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      className="absolute inset-0 size-full object-cover"
                      onError={(event) => {
                        event.currentTarget.hidden = true;
                      }}
                    />
                  )}
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/30 via-black/10 to-transparent"
                  />

                  <div className="absolute inset-x-2 top-2 flex items-start justify-between gap-1">
                    {unit.isWinner ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white shadow-xs">
                        Winner
                      </span>
                    ) : !unit.isQualified ? (
                      <span className="inline-flex items-center rounded-full bg-white/90 px-2 py-0.5 text-[10.5px] font-medium text-zinc-700 shadow-xs backdrop-blur-xs">
                        Testing
                      </span>
                    ) : (
                      <span />
                    )}
                    {unit.shortVideo && (
                      <span className="rounded-full bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-xs">
                        &lt;15s
                      </span>
                    )}
                  </div>

                  {unit.videoUrl && (
                    <button
                      type="button"
                      aria-label={`Play ${unit.name}`}
                      onClick={() => onPlayCreative(unit)}
                      className="press absolute inset-0 m-auto grid size-10 place-items-center rounded-full bg-white/92 text-zinc-900 shadow-md backdrop-blur-xs transition-transform hover:scale-105"
                    >
                      <PlayIcon size={16} />
                    </button>
                  )}

                  <div className="absolute inset-x-2 bottom-2 flex items-center justify-between gap-1">
                    {shownEditors.length > 0 ? (
                      <div
                        className="flex items-center -space-x-2"
                        title={editorsSummary}
                        aria-label={`Editors: ${editorsSummary}`}
                      >
                        {shownEditors.map((editor) => (
                          <Avatar
                            key={editor.editorId}
                            src={editor.avatarUrl}
                            name={editor.displayName}
                            size={26}
                            className="ring-2 ring-white"
                          />
                        ))}
                        {overflowEditors > 0 && (
                          <span className="relative inline-grid size-[26px] place-items-center rounded-full bg-zinc-900 text-[10px] font-semibold text-white ring-2 ring-white">
                            +{overflowEditors}
                          </span>
                        )}
                      </div>
                    ) : (
                      <Link
                        href="/assign?filter=review"
                        className="rounded-full bg-white/90 px-2 py-0.5 text-[10.5px] font-medium text-zinc-800 shadow-xs backdrop-blur-xs hover:bg-white"
                      >
                        Unlinked
                      </Link>
                    )}
                  </div>
                </div>

                <div className="flex min-w-0 flex-1 flex-col justify-between gap-2 px-0.5">
                  <div className="min-w-0">
                    <Link
                      href={cardHref}
                      title={unit.name}
                      className="line-clamp-1 text-[13.5px] font-semibold leading-snug text-zinc-900 hover:text-primary"
                    >
                      {unit.name}
                    </Link>
                    <p className="mt-0.5 truncate text-[11.5px] text-zinc-500">
                      {tab === "recent"
                        ? creativeLaunchLabel(unit)
                        : unit.editors.length > 0
                          ? unit.editors.map((e) => e.displayName).join(", ")
                          : "Assign an editor"}
                    </p>
                  </div>

                  <dl className="grid grid-cols-2 gap-1.5 border-t border-black/[0.06] pt-2 tabular-nums">
                    <div>
                      <dt className="text-[10.5px] font-medium uppercase tracking-wide text-zinc-400">
                        ROAS
                      </dt>
                      <dd className="text-[13.5px] font-semibold text-zinc-900">
                        {value(unit.roas, "×")}
                      </dd>
                    </div>
                    <div className="text-right">
                      <dt className="text-[10.5px] font-medium uppercase tracking-wide text-zinc-400">
                        Spend
                      </dt>
                      <dd className="truncate text-[12.5px] font-medium text-zinc-700" title={money(unit.spend, currency)}>
                        {money(unit.spend, currency)}
                      </dd>
                    </div>
                  </dl>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

function NeedsAttentionList({ items }: { items: readonly AttentionItem[] }) {
  if (items.length === 0) {
    return (
      <div className="flex items-center gap-3 rounded-[16px] bg-black/[0.03] px-4 py-3.5 text-sm text-zinc-600 ring-1 ring-black/[0.045]">
        <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-emerald-500/12 text-emerald-700">
          <CheckCircle2 className="size-4" aria-hidden />
        </span>
        <div>
          <p className="font-medium text-zinc-900">All caught up</p>
          <p className="text-xs text-zinc-500">
            No pending submission approvals, overdue deadlines, or unlinked ads right now.
          </p>
        </div>
      </div>
    );
  }

  return (
    <ul className="pr-list" style={{ margin: "4px 0 0", gap: "6px" }}>
      {items.map((item) => {
        const Icon =
          item.id === "pending_approvals"
            ? ClipboardCheck
            : item.id === "overdue_briefs"
              ? AlertCircle
              : Link2Off;
        return (
          <li
            key={item.id}
            className="pr-row"
            style={{
              backgroundColor: "var(--fill-1)",
              borderRadius: "16px",
              padding: "10px 14px",
              boxShadow: "inset 0 0 0 1px rgb(var(--ad-ink) / 0.045)",
            }}
          >
            <span className="status-dot" data-kind={item.tone}>
              <Icon className="size-4" aria-hidden />
            </span>
            <div className="pr-text">
              <p className="pr-title font-medium">{item.title}</p>
              <p className="pr-sub">{item.subtitle}</p>
            </div>
            <span className="pill" data-kind={item.tone}>
              {item.pillLabel}
            </span>
            <Link
              href={item.href}
              className="btn-details press inline-flex items-center justify-center"
              style={{ width: "auto", padding: "0 14px", fontSize: "13.5px" }}
            >
              {item.actionLabel}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function VideoPreviewModal({
  creative,
  onClose,
}: {
  creative: OverviewCreativeUnit;
  onClose: () => void;
}) {
  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!creative.videoUrl) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Video preview: ${creative.name}`}
      className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-4 backdrop-blur-xs"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex w-full max-w-sm flex-col gap-3 rounded-[20px] bg-white p-3.5 shadow-2xl">
        <div className="flex items-center justify-between gap-2">
          <p className="truncate text-sm font-semibold text-zinc-900">{creative.name}</p>
          <button
            type="button"
            aria-label="Close video preview"
            onClick={onClose}
            className="grid size-7 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
          >
            <CloseIcon size={15} />
          </button>
        </div>
        <video
          src={creative.videoUrl}
          controls
          autoPlay
          playsInline
          className="aspect-[9/16] w-full rounded-[14px] bg-black object-contain"
        />
      </div>
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div role="status" aria-label="Loading overview" className="flex flex-col gap-3">
      <div className="stats">
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className="h-[118px] animate-pulse rounded-[18px] bg-black/[0.04] motion-reduce:animate-none"
          />
        ))}
      </div>
      <div className="overview-grid">
        <div className="h-[268px] animate-pulse rounded-[18px] bg-black/[0.04] motion-reduce:animate-none" />
        <div className="h-[268px] animate-pulse rounded-[18px] bg-black/[0.04] motion-reduce:animate-none" />
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div
            key={i}
            className={cn(
              "aspect-[9/16] animate-pulse rounded-[18px] bg-black/[0.04] motion-reduce:animate-none",
              i >= 2 && "hidden sm:block",
              i >= 3 && "hidden lg:block",
            )}
          />
        ))}
      </div>
    </div>
  );
}

export function OverviewDashboard({
  workspace,
  today,
  initialNowMs,
  editorSpend = null,
  editorSpendPromise = null,
}: {
  workspace: number;
  today: string;
  initialNowMs?: number;
  editorSpend?: EditorSpendSummary | null;
  editorSpendPromise?: Promise<EditorSpendSummary | null> | null;
}) {
  const router = useRouter();
  const pathname = usePathname() || "/";
  const searchParams = useSearchParams();
  const selection = useMemo(
    () => resolveOverviewSelection(searchParams, today),
    [searchParams, today],
  );
  const [nowMs, setNowMs] = useState(() => initialNowMs ?? Date.parse(`${today}T12:00:00Z`));

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const updateQuery = useCallback(
    (next: { preset: RangePreset; from: string; to: string; productId: number | null }) => {
      const qs = buildOverviewSearch(next);
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [pathname, router],
  );

  const handleSelectPreset = useCallback(
    (preset: RangePreset) => {
      if (preset === "custom") {
        updateQuery({
          preset: "custom",
          from: selection.from,
          to: selection.to,
          productId: selection.productId,
        });
        return;
      }
      const dates = presetDates(preset, today);
      updateQuery({
        preset,
        from: dates.from,
        to: dates.to,
        productId: selection.productId,
      });
    },
    [selection.from, selection.to, selection.productId, today, updateQuery],
  );

  const handleApplyCustomDates = useCallback(
    (from: string, to: string) => {
      updateQuery({
        preset: "custom",
        from,
        to,
        productId: selection.productId,
      });
    },
    [selection.productId, updateQuery],
  );

  const handleSelectProduct = useCallback(
    (productId: number | null) => {
      updateQuery({
        preset: selection.preset,
        from: selection.from,
        to: selection.to,
        productId,
      });
    },
    [selection.from, selection.preset, selection.to, updateQuery],
  );

  const { catalogState, periodState, retry } = useOverviewData({
    workspaceId: workspace,
    from: selection.from,
    to: selection.to,
    prevFrom: selection.prevFrom,
    productId: selection.productId,
    enabled: selection.error === null,
  });

  const catalog = catalogState.kind === "ready" ? catalogState.catalog : null;
  const payload = periodState.kind === "ready" ? periodState.payload : null;
  const data = useMemo(
    () =>
      catalog && payload && selection.error === null
        ? { catalog, scoreboard: payload.scoreboard, metrics: payload.metrics }
        : null,
    [catalog, payload, selection.error],
  );

  const loadError =
    selection.error ??
    (catalogState.kind === "error"
      ? catalogState.message
      : periodState.kind === "error"
        ? periodState.message
        : null);

  const fallback = loadError ? (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] bg-red-500/8 px-5 py-4 text-sm text-red-700 ring-1 ring-red-500/20"
    >
      <span className="flex items-center gap-2">
        <AlertCircle className="size-4 shrink-0" aria-hidden />
        {loadError}
      </span>
      {selection.error ? (
        <DashboardButton variant="secondary" size="sm" onClick={() => handleSelectPreset("month")}>
          Reset dates
        </DashboardButton>
      ) : (
        <DashboardButton variant="secondary" size="sm" onClick={retry}>
          Retry
        </DashboardButton>
      )}
    </div>
  ) : (
    <OverviewSkeleton />
  );

  return (
    <OverviewView
      workspaceId={workspace}
      selection={selection}
      products={catalog?.products ?? []}
      data={data}
      editorSpend={editorSpend}
      editorSpendPromise={editorSpendPromise}
      fallback={fallback}
      nowMs={nowMs}
      onSelectPreset={handleSelectPreset}
      onApplyCustomDates={handleApplyCustomDates}
      onSelectProduct={handleSelectProduct}
    />
  );
}
