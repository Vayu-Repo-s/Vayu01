import Link from "next/link";
import { Film } from "lucide-react";
import { Tooltip } from "radix-ui";
import { useState, type ReactNode } from "react";
import { Avatar } from "@/components/analytics-dashboard/ui";
import { workspaceAvatar } from "../_manage/avatar";
import { Badge } from "@/components/ui/badge";
import { editorLevelLabel } from "@/lib/workspaces/navigation";
import { cn } from "@/lib/utils";
import {
  creativeTitle,
  DEFAULT_DISPLAY,
  editorHref,
  isLowData,
  roles,
  safeThumbnail,
  value,
  winRate,
  type LeaderboardCreative,
  type DisplayLevel,
  type LeaderboardBoard,
  type LeaderboardEditor,
  type WorkspaceLeaderboard,
} from "./model";

const medals: Record<number, readonly [string, string]> = {
  1: ["🥇", "Rank 1, gold medal"],
  2: ["🥈", "Rank 2, silver medal"],
  3: ["🥉", "Rank 3, bronze medal"],
};

const headCell = "pb-1 pt-2.5 text-xs font-medium text-muted-foreground";
const wideHeadCell = "hidden px-3 text-right @2xl:table-cell";
const wideCell = "hidden px-3 text-right tabular-nums @2xl:table-cell";
const narrowLine = "text-xs tabular-nums text-muted-foreground @2xl:hidden";
const boardBody =
  "text-card-foreground [&_td]:border-y [&_td]:border-border [&_td]:bg-card [&_td]:transition-colors [&_th]:border-y [&_th]:border-border [&_th]:bg-card [&_th]:transition-colors [&_tr:hover>td]:bg-secondary/60 [&_tr:hover>th]:bg-secondary/60 [&_tr>:first-child]:rounded-l-xl [&_tr>:first-child]:border-l [&_tr>:last-child]:rounded-r-xl [&_tr>:last-child]:border-r";

export const submittedHelp =
  "Unique videos first submitted in the selected period. Resubmissions are not counted.";

/** Opens on hover, keyboard focus and tap; Radix would otherwise close on press, which leaves touch with nothing. */
function SubmittedTip({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip.Provider delayDuration={200}>
      <Tooltip.Root open={open} onOpenChange={setOpen}>
        <Tooltip.Trigger
          type="button"
          className="cursor-help rounded-sm underline decoration-dotted underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.preventDefault();
            setOpen(true);
          }}
        >
          {children}
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            sideOffset={6}
            collisionPadding={8}
            className="z-50 max-w-60 rounded-md border bg-popover px-3 py-2 text-xs font-normal text-popover-foreground shadow-md"
          >
            {submittedHelp}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function RankCell({ rank }: { rank: number | null }) {
  const medal = rank === null ? undefined : medals[rank];
  return (
    <td className="py-4 pl-2 text-center font-semibold tabular-nums text-muted-foreground">
      {medal ? (
        <span role="img" aria-label={medal[1]} className="text-xl">
          {medal[0]}
        </span>
      ) : rank === null ? (
        <>
          <span aria-hidden>—</span>
          <span className="sr-only">Unranked</span>
        </>
      ) : (
        rank
      )}
    </td>
  );
}

function ScoreCell({ score }: { score: number | null }) {
  return <td className="py-4 pr-4 text-right text-base font-semibold tabular-nums">{value(score)}</td>;
}

function EditorRow({ editor, workspace, href }: { editor: LeaderboardEditor; workspace: number; href: string | null }) {
  const identity = (
    <>
      <Avatar src={workspaceAvatar(editor.avatar_url, workspace)} name={editor.display_name} size={36} />
      <span className="min-w-0 break-words font-semibold">{editor.display_name}</span>
    </>
  );
  return (
    <tr>
      <RankCell rank={editor.rank} />
      <th scope="row" className="px-2 py-4 text-left font-normal">
        <div className="flex flex-col items-start gap-1.5">
          {href ? (
            <Link
              href={href}
              className="flex max-w-full items-center gap-2.5 rounded-md outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {identity}
            </Link>
          ) : (
            <div className="flex max-w-full items-center gap-2.5">{identity}</div>
          )}
          <span className="flex flex-wrap gap-1">
            <Badge variant="outline">{editorLevelLabel(editor.level)}</Badge>
            {editor.is_viewer && <Badge variant="secondary">You</Badge>}
            {isLowData(editor) && <Badge variant="secondary">Low Data</Badge>}
          </span>
          <span className={narrowLine}>
            <SubmittedTip>{editor.submitted_videos} submitted</SubmittedTip> · {editor.approved_videos} approved ·{" "}
            {value(editor.winning_creatives)} wins · {winRate(editor)} win rate
          </span>
        </div>
      </th>
      <td className={wideCell}>{editor.submitted_videos}</td>
      <td className={wideCell}>{editor.approved_videos}</td>
      <td className={wideCell}>{value(editor.winning_creatives)}</td>
      <td className={wideCell}>{winRate(editor)}</td>
      <ScoreCell score={editor.overall_score} />
    </tr>
  );
}

function CreativeRow({
  creative,
  workspace,
  display,
}: {
  creative: LeaderboardCreative;
  workspace: number;
  display: DisplayLevel;
}) {
  const thumbnail = safeThumbnail(creative.thumbnail_url);
  const title = creativeTitle(creative, display);
  const hold = value(creative.hold_rate_pct, "%");
  return (
    <tr>
      <RankCell rank={creative.rank} />
      <th scope="row" className="px-2 py-4 text-left font-normal">
        <div className="flex items-start gap-3">
          <span className="relative grid size-10 shrink-0 place-items-center overflow-hidden rounded-lg bg-secondary text-primary @2xl:size-14">
            <Film aria-hidden size={18} />
            {thumbnail && (
              // External thumbnails are short-lived and served by arbitrary ad accounts.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={thumbnail}
                src={thumbnail}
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
          <div className="flex min-w-0 flex-col items-start gap-1.5">
            <span className="max-w-full break-words font-semibold @2xl:line-clamp-2" title={title}>
              {title}
            </span>
            <span className="flex max-w-full items-center gap-1.5 text-xs text-muted-foreground">
              <Avatar src={workspaceAvatar(creative.editor_avatar_url, workspace)} name={creative.editor_name} size={22} />
              <span className="min-w-0 break-words">{creative.editor_name}</span>
            </span>
            <span className="flex flex-wrap gap-1">
              <Badge variant="outline">{roles[creative.role]}</Badge>
              {creative.is_winner && <Badge>Winner</Badge>}
              {creative.is_short_video && <Badge variant="outline">&lt;15s</Badge>}
              {creative.low_data && <Badge variant="secondary">Low Data</Badge>}
            </span>
            <span className={narrowLine}>
              Hook {value(creative.hook_rate_pct, "%")} · {creative.is_short_video ? "Completion hold" : "Hold"} {hold} ·
              Outbound CTR {value(creative.outbound_ctr_pct, "%")}
            </span>
          </div>
        </div>
      </th>
      <td className={wideCell}>{value(creative.hook_rate_pct, "%")}</td>
      <td className={wideCell}>
        {hold}
        {creative.is_short_video && <span className="block text-xs text-muted-foreground">Completion</span>}
      </td>
      <td className={wideCell}>{value(creative.outbound_ctr_pct, "%")}</td>
      <ScoreCell score={creative.creative_score} />
    </tr>
  );
}

function Table({
  caption,
  subject,
  metrics,
  children,
}: {
  caption: string;
  subject: string;
  metrics: readonly (readonly [string, ReactNode])[];
  children: React.ReactNode;
}) {
  // Four columns need the narrower width until there is room for the editor's name.
  const width = metrics.length > 3 ? "w-24 @4xl:w-32" : "w-32";
  return (
    <table className="w-full table-fixed border-separate border-spacing-y-2.5 text-sm">
      <caption className="sr-only">{caption}</caption>
      <thead>
        <tr>
          <th scope="col" className={headCell + " w-14 pl-2 text-center"}>
            Rank
          </th>
          <th scope="col" className={headCell + " px-2 text-left"}>
            {subject}
          </th>
          {metrics.map(([name, label]) => (
            <th key={name} scope="col" className={cn(headCell, wideHeadCell, width)}>
              {label}
            </th>
          ))}
          <th scope="col" className={headCell + " w-16 pr-4 text-right"}>
            Score
          </th>
        </tr>
      </thead>
      <tbody className={boardBody}>{children}</tbody>
    </table>
  );
}

function Nothing({ children }: { children: React.ReactNode }) {
  return <p className="border-y border-border py-12 text-center text-sm text-muted-foreground">{children}</p>;
}

/** `canDrill` is true only for Owners/Admins; editors never get a link to /editors/[id]. */
export function Board({
  data,
  workspace,
  canDrill,
  show,
  display = DEFAULT_DISPLAY,
}: {
  data: WorkspaceLeaderboard;
  workspace: number;
  canDrill: boolean;
  show: LeaderboardBoard;
  /** Creatives only: which name titles each row. */
  display?: DisplayLevel;
}) {
  return (
    <div className="@container">
      {show === "editors" ? (
        data.editors.length ? (
          <Table
            caption="Top editors"
            subject="Editor"
            metrics={[
              ["submitted", <SubmittedTip key="tip">Submitted</SubmittedTip>],
              ["approved", "Approved videos"],
              ["wins", "Wins"],
              ["rate", "Win rate"],
            ]}
          >
            {data.editors.map((editor) => (
              <EditorRow
                key={editor.editor_id}
                editor={editor}
                workspace={workspace}
                href={canDrill ? editorHref(editor.editor_id, data) : null}
              />
            ))}
          </Table>
        ) : (
          <Nothing>No active editors to rank yet.</Nothing>
        )
      ) : data.top_creatives.length ? (
        <Table
          caption="Top creatives"
          subject="Creative"
          metrics={[
            ["hook", "Hook"],
            ["hold", "Hold"],
            ["ctr", "Outbound CTR"],
          ]}
        >
          {data.top_creatives.map((creative) => (
            <CreativeRow
              key={creative.unit_key + ":" + creative.editor_id + ":" + creative.role}
              creative={creative}
              workspace={workspace}
              display={display}
            />
          ))}
        </Table>
      ) : (
        <Nothing>No creatives in this period.</Nothing>
      )}
    </div>
  );
}
