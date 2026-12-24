import Image from "next/image";
import {
  ClipboardList,
  LayoutDashboard,
  Link2,
  Settings,
  SlidersHorizontal,
  Trophy,
  Users,
  UsersRound,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import styles from "./access.module.css";

// Fictional, static content: this renders before sign-in and must never read data.
const navigation = [
  { label: "Overview", icon: LayoutDashboard },
  { label: "Leaderboard", icon: Trophy },
  { label: "Editors", icon: Users },
  { label: "Assign", icon: Link2 },
  { label: "Submissions", icon: ClipboardList },
  { label: "Products & Team", icon: UsersRound },
  { label: "Data & Settings", icon: Settings },
];

const editors = [
  { name: "Maya Torres", level: "Editor", score: 92, videos: 14, winRate: 48, portrait: 1 },
  { name: "Jon Bell", level: "Editor", score: 87, videos: 12, winRate: 41, portrait: 70 },
  { name: "Priya Nair", level: "Intern", score: 81, videos: 9, winRate: 36, portrait: 16 },
  { name: "Leo Martin", level: "Editor", score: 76, videos: 11, winRate: 30, portrait: 10 },
  { name: "Sam Okafor", level: "Intern", score: 69, videos: 7, winRate: 27, portrait: 0 },
  { name: "Noor Haddad", level: "Editor", score: 64, videos: 8, winRate: 22, portrait: 15 },
];

const creatives = [
  { title: "Unboxing in three seconds", editor: "Maya Torres", role: "Hook", score: 94, hook: 41, art: "#f7b267, #f25c54" },
  { title: "Before and after split", editor: "Jon Bell", role: "Full video", score: 89, hook: 36, art: "#8ecae6, #3a6ea5" },
  { title: "Founder voiceover", editor: "Priya Nair", role: "Body", score: 83, hook: 31, art: "#b7e4c7, #40916c" },
  { title: "Three reasons to switch", editor: "Leo Martin", role: "CTA", score: 78, hook: 29, art: "#cdb4db, #7b5ea7" },
  { title: "Desk setup refresh", editor: "Sam Okafor", role: "Hook", score: 72, hook: 27, art: "#ffc8dd, #c9577d" },
];

function Rank({ rank }: { rank: number }) {
  return (
    <span className="grid h-6 min-w-8 place-items-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">
      #{rank}
    </span>
  );
}

function Column({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <span className="text-xs font-semibold">{title}</span>
      <div className="divide-y overflow-hidden rounded-2xl border bg-card shadow-sm">{children}</div>
    </div>
  );
}

export function ProductPreview() {
  return (
    <div className={styles.preview} aria-hidden="true">
      <div className={styles.device}>
        <div className={styles.screen}>
          <div className="flex w-40 shrink-0 flex-col gap-1 border-r border-sidebar-border bg-sidebar p-3 text-sidebar-foreground">
            <span className="mb-3 px-2 pt-1 text-sm font-semibold">LivePal</span>
            {navigation.map(({ label, icon: Icon }) => (
              <span
                key={label}
                className={
                  "flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs " +
                  (label === "Leaderboard"
                    ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground [&_svg]:text-sidebar-primary"
                    : "text-sidebar-foreground/65")
                }
              >
                <Icon size={14} />
                {label}
              </span>
            ))}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-4 p-5">
            <div className="flex items-end gap-3">
              <span className="text-xl font-semibold tracking-tight">Leaderboard</span>
              <span className="pb-0.5 text-xs text-muted-foreground">Last 7 days</span>
              <span className="ml-auto flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium">
                <SlidersHorizontal size={12} />
                Filters
              </span>
            </div>
            <div className="flex items-start gap-4">
              <Column title="Editors">
                {editors.map((editor, index) => (
                  <div key={editor.name} className="flex items-center gap-2.5 px-3 py-3">
                    <Rank rank={index + 1} />
                    <Image
                      src={`/peeps/v1/${editor.portrait}.svg`}
                      alt=""
                      width={36}
                      height={36}
                      unoptimized
                      className="size-9 shrink-0 rounded-full"
                    />
                    <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
                      <span className="truncate text-xs font-semibold">{editor.name}</span>
                      <Badge variant="outline">{editor.level}</Badge>
                    </span>
                    <span className="flex flex-col items-end text-[11px] tabular-nums text-muted-foreground">
                      <span className="text-sm font-semibold text-foreground">{editor.score}</span>
                      <span>{editor.videos} videos</span>
                      <span>{editor.winRate}% wins</span>
                    </span>
                  </div>
                ))}
              </Column>
              <Column title="Top Creatives">
                {creatives.map((creative, index) => (
                  <div key={creative.title} className="flex items-center gap-2.5 px-3 py-3">
                    <Rank rank={index + 1} />
                    <span
                      className="size-12 shrink-0 rounded-lg"
                      style={{ backgroundImage: `linear-gradient(150deg, ${creative.art})` }}
                    />
                    <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
                      <span className="max-w-full truncate text-xs font-semibold">{creative.title}</span>
                      <span className="text-[11px] text-muted-foreground">{creative.editor}</span>
                      <Badge variant="outline">{creative.role}</Badge>
                    </span>
                    <span className="flex flex-col items-end text-[11px] tabular-nums text-muted-foreground">
                      <span className="text-sm font-semibold text-foreground">{creative.score}</span>
                      <span>Hook {creative.hook}%</span>
                    </span>
                  </div>
                ))}
              </Column>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
