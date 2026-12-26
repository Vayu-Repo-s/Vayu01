"use client";

import { FeedbackProvider, FeedbackTags } from "../_feedback/tags";
import { useEffect, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Film } from "lucide-react";
import type { MyPerformance } from "@/lib/analytics/payloads";
import { isHttpsUrl } from "@/lib/validation/https-url";
import { FilterPopover } from "@/components/filter-popover";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { workspaceAvatar } from "../_manage/avatar";
import { formatRangeCaption } from "../_overview/model";
import {
  craftTags,
  hoursLabel,
  operationsScoreLabel,
  periodError,
  periodFilters,
  roles,
  value,
  watchMyPerformance,
  type EditorVideo,
  type MyPerformanceState,
} from "./model";
import { RegenerateAvatar } from "./regenerate-avatar";

type MetricItem = [string, string, React.ReactNode?];

function MetricGrid({
  items,
  large = false,
}: {
  items: MetricItem[];
  large?: boolean;
}) {
  return (
    <dl
      className={cn(
        "grid grid-cols-2 gap-x-4 gap-y-5 tabular-nums",
        large ? "sm:grid-cols-3 lg:grid-cols-4" : "sm:grid-cols-3 lg:grid-cols-4",
      )}
    >
      {items.map(([label, metric, badge]) => (
        <div key={label} className="min-w-0">
          <dt className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>{label}</span>
            {badge}
          </dt>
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

function AvatarBadge({
  workspace,
  name,
  url,
}: {
  workspace: number;
  name: string;
  url: string | null;
}) {
  const safeUrl = workspaceAvatar(url, workspace);
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join("")
    .toUpperCase();
  return (
    <span className="relative grid size-12 shrink-0 place-items-center overflow-hidden rounded-full bg-primary font-medium text-primary-foreground">
      {initials || "E"}
      {safeUrl && (
        // Avatars may be external HTTPS links or authenticated same-workspace paths.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={safeUrl}
          src={safeUrl}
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

function VideoThumbnail({ url }: { url: string | null }) {
  const safeUrl = url && isHttpsUrl(url) ? url : null;
  return (
    <span className="relative grid h-24 w-16 shrink-0 place-items-center overflow-hidden rounded-lg bg-primary text-primary-foreground">
      <Film aria-hidden />
      {safeUrl && (
        // External thumbnails are short-lived and served by arbitrary ad accounts.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={safeUrl}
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

function PeriodForm({ query, onApply }: { query: URLSearchParams; onApply: () => void }) {
  const path = usePathname();
  return (
    <form
      className="grid grid-cols-2 items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const params = new URLSearchParams();
        new FormData(event.currentTarget).forEach((v, k) => {
          if (v) params.set(k, String(v));
        });
        window.history.pushState(null, "", path + "?" + params);
        onApply();
      }}
    >
      {(["from", "to"] as const).map((key) => (
        <Field key={key}>
          <FieldLabel htmlFor={key}>{key === "from" ? "From" : "To"}</FieldLabel>
          <Input
            className="min-w-0"
            type="date"
            required
            id={key}
            name={key}
            defaultValue={query.get(key) ?? ""}
          />
        </Field>
      ))}
      <Button type="submit" className="col-span-2">
        Apply dates
      </Button>
    </form>
  );
}

export function MyPerformanceView({
  workspace,
  data,
  avatarAction,
}: {
  workspace: number;
  data: MyPerformance;
  avatarAction?: React.ReactNode;
}) {
  const lowDataFlag = (
    <Badge variant="outline">Low Data</Badge>
  );
  const ops = data.operations;
  return (
    <>
      <section
        aria-label="Editor profile"
        className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-5"
      >
        <div className="flex items-center gap-3.5">
          <AvatarBadge
            workspace={workspace}
            name={data.display_name}
            url={data.avatar_url}
          />
          <div className="min-w-0">
            <h2 className="break-words text-lg font-semibold">
              {data.display_name}
            </h2>
            <p className="text-xs text-muted-foreground">
              {data.total_units}{" "}
              {data.total_units === 1 ? "video" : "videos"} in period
            </p>
            {avatarAction}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">
            {data.level === "intern" ? "Intern" : "Editor"}
          </Badge>
        </div>
      </section>

      <section
        aria-label="Craft and score summary"
        className="rounded-xl border bg-card p-5"
      >
        <MetricGrid
          large
          items={[
            [
              "Hook rate",
              value(data.hook_rate_pct, "%"),
              data.low_data.hook ? lowDataFlag : null,
            ],
            [
              "Hold rate",
              value(data.hold_rate_pct, "%"),
              data.low_data.hold ? lowDataFlag : null,
            ],
            ["Win rate", value(data.win_rate_pct, "%")],
            ["Approved videos", value(data.approved_videos)],
            ["Creative score", value(data.creative_score)],
            ["Operations score", operationsScoreLabel(data)],
            ["Volume score", value(data.volume_score)],
            ["Overall score", value(data.overall_score)],
          ]}
        />
      </section>

      <p className="text-xs text-muted-foreground">
        Scores are calculated out of 100 from your creative metrics (Hook, Hold,
        CTR, and Win Rate), submission turnaround, and approved videos.
      </p>

      <section
        aria-label="Operations summary"
        className="flex flex-col gap-4 rounded-xl border bg-card p-5"
      >
        <h2 className="text-base font-semibold">Operations</h2>
        <MetricGrid
          items={[
            ["Completed submissions", value(ops.completed_briefs)],
            ["Avg revisions", value(ops.avg_revisions)],
            ["First-pass approval", value(ops.first_pass_approval_rate_pct, "%")],
            ["On-time delivery", value(ops.on_time_delivery_rate_pct, "%")],
            ["Avg response time", hoursLabel(ops.avg_response_hours)],
            ["Avg creation time", hoursLabel(ops.avg_creation_hours)],
            ["Avg revision time", hoursLabel(ops.avg_revision_hours)],
          ]}
        />
      </section>

      <FeedbackProvider key={data.editor_id} workspace={workspace}>
        <VideoList videos={data.videos} />
      </FeedbackProvider>
    </>
  );
}

function VideoList({ videos }: { videos: EditorVideo[] }) {
  return (
    <section aria-label="Videos">
      <h2 className="mb-4 text-lg font-semibold">Videos ({videos.length})</h2>
      {videos.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No videos in this period</EmptyTitle>
            <EmptyDescription>
              Try a wider date range once your assigned videos have delivery.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="divide-y rounded-xl border bg-card px-5">
          {videos.map((video) => (
            <article
              key={video.creative_unit_key}
              className="grid items-center gap-5 py-5 xl:grid-cols-[2fr_1fr]"
            >
              <div className="flex items-center gap-4">
                <VideoThumbnail url={video.thumbnail_url} />
                <div className="flex min-w-0 flex-col gap-2">
                  <h3 className="break-words text-sm font-semibold">
                    {video.ad_name || video.creative_unit_key}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {video.roles.map((r) => roles[r]).join(" · ")}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <FeedbackTags
                      unitKey={video.creative_unit_key}
                      automatic={[
                        {
                          code: video.diagnostic_tag,
                          label: craftTags[video.diagnostic_tag],
                        },
                        ...(video.short_video_flag
                          ? [{ code: "short_video", label: "<15s" }]
                          : []),
                      ]}
                    />
                  </div>
                </div>
              </div>
              <dl className="grid grid-cols-2 gap-4 tabular-nums">
                <div>
                  <dt className="text-xs text-muted-foreground">Hook rate</dt>
                  <dd className="mt-1 text-base font-semibold">
                    {value(video.hook_rate_pct, "%")}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {video.short_video_flag
                      ? "Completion hold rate"
                      : "Hold rate"}
                  </dt>
                  <dd className="mt-1 text-base font-semibold">
                    {value(video.hold_rate_pct, "%")}
                  </dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

export function MyPerformanceDashboard({
  workspace,
  today,
}: {
  workspace: number;
  today: string;
}) {
  const params = useSearchParams();
  const query = periodFilters(params, today);
  const issue = periodError(query);
  const url = issue
    ? null
    : `/api/workspaces/${workspace}/my-performance?${query}`;
  const [state, setState] = useState<MyPerformanceState>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!url) return;
    return watchMyPerformance(workspace, url, setState);
  }, [workspace, url, attempt]);

  const current = state?.key === url ? state : undefined;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">
          My performance
        </h1>
        <p className="text-sm text-muted-foreground">
          Your personal craft metrics, scores, and turnaround feedback.
        </p>
      </header>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {!issue && (
          <p className="mr-auto text-sm text-muted-foreground">
            {formatRangeCaption(query.get("from")!, query.get("to")!)}
          </p>
        )}
        <FilterPopover
          label="Filter my performance"
          active={query.toString() === periodFilters(new URLSearchParams(), today).toString() ? 0 : 1}
        >
          {(close) => <PeriodForm key={query.toString()} query={query} onApply={close} />}
        </FilterPopover>
      </div>
      {issue ? (
        <p role="alert" className="text-sm text-destructive">
          {issue}
        </p>
      ) : current?.failure?.kind === "unlinked" ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No editor profile linked</EmptyTitle>
            <EmptyDescription>{current.failure.message}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : current?.failure ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-destructive">{current.failure.message}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setState(undefined);
              setAttempt((n) => n + 1);
            }}
          >
            Retry
          </Button>
        </div>
      ) : !current?.data ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading your performance…
        </p>
      ) : (
        <MyPerformanceView
          workspace={workspace}
          data={current.data}
          avatarAction={
            <RegenerateAvatar
              workspace={workspace}
              current={current.data.avatar_url}
              onChange={(avatar_url) => {
                setState((shown) => shown?.data && { ...shown, data: { ...shown.data, avatar_url } });
                // Refetch, so a request sent before the change can't restore the old picture.
                setAttempt((n) => n + 1);
              }}
            />
          }
        />
      )}
    </div>
  );
}
