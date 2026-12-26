import { FeedbackTags } from "../_feedback/tags";
import { avatarSource } from "../_manage/avatar";
import Link from "next/link";
import { ArrowUpRight, Film } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  diagnostics,
  operationsLabel,
  winRateLabel,
  money,
  quadrant,
  quadrants,
  ranking,
  roles,
  tiers,
  value,
  type Editor,
  type Video,
} from "./model";

type Context = {
  currency: string | null;
  role: keyof typeof roles | null;
  suffix: string;
  status?: Map<number, string>;
};
type Item = [string, string];

export function Metrics({ items, large = false }: { items: Item[]; large?: boolean }) {
  return (
    <dl
      className={cn(
        "grid grid-cols-2 gap-x-4 gap-y-5 tabular-nums",
        large ? "lg:grid-cols-5" : items.length >= 10 ? "sm:grid-cols-3 xl:grid-cols-6" : "sm:grid-cols-3",
      )}
    >
      {items.map(([label, metric]) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd
            className={cn(
              "mt-1 font-semibold tracking-tight [overflow-wrap:anywhere]",
              large ? "text-xl" : "text-base",
            )}
          >
            {metric}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function ImageFallback({ url, name }: { url: string | null; name?: string }) {
  return (
    <span
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden bg-primary font-medium text-primary-foreground",
        name ? "size-11 rounded-full" : "h-24 w-16 rounded-lg",
      )}
    >
      {name ? (
        name
          .split(/\s+/)
          .slice(0, 2)
          .map((word) => word[0])
          .join("")
          .toUpperCase()
      ) : (
        <Film aria-hidden />
      )}
      {url && (name ? avatarSource(url) : url.startsWith("https://")) && (
        // External thumbnails are short-lived and served by arbitrary ad accounts.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className="absolute inset-0 size-full object-cover"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
  );
}

function editorMetrics(e: Editor, { role, currency }: Context) {
  const craft: Item[] = [
    ["Hook", value(e.hook_rate_pct, "%")],
    ["Hold", value(e.hold_rate_pct, "%")],
    ["Outbound CTR", value(e.outbound_ctr_pct, "%")],
  ];
  const specialist = role && role !== "full";
  const primary = role === "hook" ? 0 : role === "body" ? 1 : role === "cta" ? 2 : -1;
  const items: Item[] = [
    ...(specialist ? craft.splice(primary, 1) : []),
    [specialist ? "Assisted ROAS" : "ROAS", value(e.editor_roas, "×")],
    ["Spend", money(e.spend, currency)],
    ["Revenue", money(e.purchase_value, currency)],
    ["Win rate", winRateLabel(e)],
    ...craft,
    ["Creative", value(e.creative_score)],
    ["Operations", operationsLabel(e)],
    ["Volume", value(e.volume_score)],
    ["Approved videos", value(e.approved_videos)],
    ["Overall", value(e.overall_score)],
  ];
  return items;
}
function lowDataTitle(e: Editor) {
  return Object.keys(e.low_data)
    .filter((k) => e.low_data[k as keyof Editor["low_data"]])
    .join(", ");
}
export function LowData({ editor: e }: { editor: Editor }) {
  return e.is_low_data || e.tier === "insufficient_data" ? (
    <Badge variant="outline" title={lowDataTitle(e)}>
      Low Data
    </Badge>
  ) : null;
}

const profileLabels = { ...tiers, ...quadrants, low_data: "Low Data" };
const videoLabels = { ...diagnostics, short_video: "<15s", strong_craft: "Strong craft" };

export function EditorCard({
  editor: e,
  context,
  detail = false,
}: {
  editor: Editor;
  context: Context;
  detail?: boolean;
}) {
  const group = quadrant(e);
  const status = context.status?.get(e.editor_id) ?? (context.status ? "No pending invite" : "");
  return (
    <article className="grid overflow-hidden rounded-xl border bg-card lg:grid-cols-[minmax(15rem,30%)_1fr]">
      <div className="flex flex-col items-start gap-4 border-b border-border bg-card p-5 lg:border-r lg:border-b-0">
        <div className="flex w-full items-center gap-3">
          <ImageFallback name={e.display_name} url={e.avatar_url} />
          <div className="min-w-0">
            <h3 className="break-words font-semibold">{e.display_name}</h3>
            <p className="text-xs text-muted-foreground">
              {e.is_active ? "Active" : "Archived"}
              {status && " · " + status}
            </p>
          </div>
        </div>
        <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5">
          <Badge variant="outline">{e.level === "intern" ? "Intern" : "Editor"}</Badge>
          {detail ? (
            <FeedbackTags
              unitKey={null}
              restoreLabels={profileLabels}
              automatic={[
                { code: e.tier, label: tiers[e.tier] },
                ...(group ? [{ code: group, label: quadrants[group] }] : []),
                ...(e.is_low_data || e.tier === "insufficient_data"
                  ? [{ code: "low_data", label: "Low Data", title: lowDataTitle(e) }]
                  : []),
              ]}
            />
          ) : (
            <>
              <Badge variant="secondary">{tiers[e.tier]}</Badge>
              {group && <Badge>{quadrants[group]}</Badge>}
              <LowData editor={e} />
            </>
          )}
        </div>
        {!detail && (
          <Button asChild variant="outline" size="sm" className="mt-auto">
            <Link
              href={"/editors/" + e.editor_id + context.suffix}
              aria-label={"View performance for " + e.display_name}
            >
              View performance
              <ArrowUpRight data-icon="inline-end" />
            </Link>
          </Button>
        )}
      </div>
      <div className="p-5">
        <Metrics items={editorMetrics(e, context)} />
      </div>
    </article>
  );
}

export function RankedTable({ editors, context }: { editors: Editor[]; context: Context }) {
  const { ranked, unranked } = ranking(editors);
  return (
    <div className="overflow-x-auto rounded-xl border">
      <table className="w-full whitespace-nowrap text-right text-sm tabular-nums [&_th]:p-3 [&_td]:p-3">
        <thead className="bg-card text-xs text-muted-foreground">
          <tr>
            <th>Rank</th>
            <th className="text-left">Editor</th>
            {editorMetrics(editors[0], context).map(([key]) => (
              <th key={key}>{key}</th>
            ))}
          </tr>
        </thead>
        {[ranked, unranked].map((group, i) => (
          <tbody key={i}>
            {i === 1 && group.length > 0 && (
              <tr>
                <th className="border-y bg-card text-left" colSpan={editorMetrics(editors[0], context).length + 2}>
                  Unranked · More data needed
                </th>
              </tr>
            )}
            {group.map((e) => (
              <tr className="border-t hover:bg-card" key={e.editor_id}>
                <td>{i === 0 ? e.rank : "—"}</td>
                <th className="text-left">
                  <Link
                    className="text-primary underline-offset-4 hover:underline"
                    href={"/editors/" + e.editor_id + context.suffix}
                  >
                    {e.display_name} ↗
                  </Link>{" "}
                  <LowData editor={e} />
                </th>
                {editorMetrics(e, context).map(([key, metric]) => (
                  <td key={key}>{metric}</td>
                ))}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

export function Videos({ units }: { units: Video[] }) {
  return (
    <section>
      <h2 className="mb-4 text-lg font-semibold">Videos ({units.length})</h2>
      {!units.length && <p>No videos match these filters.</p>}
      <div className="divide-y">
        {units.map((unit) => (
          <article
            key={unit.creative_unit_key}
            className="grid items-center gap-5 py-5 xl:grid-cols-[2fr_3fr]"
          >
            <div className="flex items-center gap-4">
              <ImageFallback url={unit.thumbnail_url} />
              <div className="flex min-w-0 flex-col gap-2">
                <h3 className="break-words text-sm font-semibold">
                  {unit.ad_name || unit.video_id || unit.creative_unit_key}
                </h3>
                <p className="text-xs text-muted-foreground">{unit.roles.map((r) => roles[r]).join(" · ")}</p>
                <div className="flex flex-wrap gap-1">
                  <FeedbackTags
                    unitKey={unit.creative_unit_key}
                    restoreLabels={videoLabels}
                    automatic={[
                      {
                        code: unit.diagnostic_tag,
                        label: diagnostics[unit.diagnostic_tag],
                      },
                      ...(unit.short_video_flag
                        ? [{ code: "short_video", label: "<15s" }]
                        : []),
                    ]}
                  />
                </div>
              </div>
            </div>
            <Metrics
              items={[
                ["Hook rate", value(unit.hook_rate_pct, "%")],
                [
                  unit.short_video_flag ? "Completion hold rate" : "Hold rate",
                  value(unit.hold_rate_pct, "%"),
                ],
                ["LP-ATC", value(unit.lp_atc_rate_pct, "%")],
                ["ROAS", value(unit.roas, "×")],
                ["Outbound CTR", value(unit.outbound_ctr_pct, "%")],
                ["Purchases", value(unit.purchases)],
              ]}
            />
          </article>
        ))}
      </div>
    </section>
  );
}
