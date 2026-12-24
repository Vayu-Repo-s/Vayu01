import Link from "next/link";
import { cn } from "@/lib/utils";
import { avatarSource } from "../_manage/avatar";
import { quadrant, quadrants, value, type Editor } from "./model";
import { LowData } from "./results";

export function Matrix({ editors, split, suffix }: { editors: Editor[]; split?: number; suffix: string }) {
  const missing = editors.filter((e) => !quadrant(e));
  function row(e: Editor) {
    return (
      <li key={e.editor_id}>
        <Link
          href={"/editors/" + e.editor_id + suffix}
          className="flex flex-wrap items-center justify-between gap-1 rounded-md py-2 text-sm hover:underline"
        >
          <span className="break-all font-medium">{e.display_name}</span>
          <LowData editor={e} />
          <span
            className="text-xs tabular-nums text-muted-foreground"
            aria-label={"Creative " + value(e.creative_score) + ", operations " + value(e.operations_score)}
          >
            {value(e.creative_score)} / {value(e.operations_score)}
          </span>
        </Link>
      </li>
    );
  }
  return (
    <section className="flex flex-col gap-3">
      <h3 className="font-semibold">Editor matrix</h3>
      <p className="text-sm text-muted-foreground">
        Scores show creative / operations.{split !== undefined && " Each axis splits at " + split + "."}
      </p>
      <div className="grid grid-cols-[auto_1fr] gap-2">
        <span className="self-center text-xs font-medium [writing-mode:vertical-rl] rotate-180">
          Operations →
        </span>
        <div className="grid min-w-0 grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border">
          {Object.entries(quadrants).map(([key, label]) => {
            const group = editors.filter((e) => quadrant(e) === key);
            const right = key === "a_player" || key === "slow_winner";
            const upper = key === "a_player" || key === "fast_grinder";
            return (
              <div
                key={key}
                className={cn(
                  "min-w-0 p-3 sm:p-5",
                  key === "a_player" ? "bg-accent/70" : "bg-card",
                )}
              >
                <h4 className="text-sm font-semibold">
                  {label} · {group.length}
                </h4>
                <p className="mb-3 text-xs text-muted-foreground">
                  {right ? "High" : "Low"} creative · {upper ? "High" : "Low"} operations
                </p>
                {split !== undefined && (
                  <div className="relative mx-2 my-5 h-28 rounded bg-muted/60">
                    {group.map((e) => (
                      <Link
                        key={e.editor_id}
                        href={"/editors/" + e.editor_id + suffix}
                        title={
                          e.display_name + " · " + value(e.creative_score) + " / " + value(e.operations_score)
                        }
                        aria-label={"Open " + e.display_name}
                        className="absolute grid size-6 -translate-x-1/2 translate-y-1/2 place-items-center rounded-full bg-primary text-[10px] font-medium text-primary-foreground ring-2 ring-background hover:z-10 focus:z-10"
                        style={{
                          left: axis(e.creative_score!, split, right),
                          bottom: axis(e.operations_score!, split, upper),
                        }}
                      >
                        {e.display_name.slice(0, 2).toUpperCase()}
                        {avatarSource(e.avatar_url) && (
                          // Private avatars require the browser session cookie.
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            key={e.avatar_url}
                            src={e.avatar_url!}
                            alt=""
                            loading="lazy"
                            referrerPolicy="no-referrer"
                            className="absolute inset-0 size-full rounded-full object-cover"
                            onError={(event) => {
                              event.currentTarget.hidden = true;
                            }}
                          />
                        )}
                      </Link>
                    ))}
                  </div>
                )}
                <ul className="divide-y">{group.map(row)}</ul>
              </div>
            );
          })}
        </div>
        <span className="col-start-2 text-center text-xs font-medium">Creative →</span>
      </div>
      {missing.length > 0 && (
        <>
          <h4 className="mt-3 text-sm font-medium">Waiting for both scores ({missing.length})</h4>
          <ul className="divide-y">{missing.map(row)}</ul>
        </>
      )}
    </section>
  );
}

// Scale each half independently so extreme workspace thresholds leave room for labels.
function axis(score: number, split: number, high: boolean) {
  const span = high ? 100 - split : split;
  return (span ? Math.min(100, Math.max(0, (100 * (score - (high ? split : 0))) / span)) : 50) + "%";
}
