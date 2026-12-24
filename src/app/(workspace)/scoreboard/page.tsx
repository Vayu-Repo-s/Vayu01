import { Suspense } from "react";
import { redirect } from "next/navigation";

type Search = Promise<Record<string, string | string[] | undefined>>;

/** Old bookmarks: /scoreboard is now /leaderboard, with the same query. */
export async function ScoreboardRedirect({ searchParams }: { searchParams: Search }): Promise<never> {
  const query = new URLSearchParams();
  for (const [key, found] of Object.entries(await searchParams)) {
    for (const item of [found].flat()) {
      if (item !== undefined) query.append(key, item);
    }
  }
  redirect("/leaderboard" + (query.size ? "?" + query : ""));
}

export default function Page({ searchParams }: { searchParams: Search }) {
  return (
    <Suspense fallback={<p role="status">Opening leaderboard…</p>}>
      <ScoreboardRedirect searchParams={searchParams} />
    </Suspense>
  );
}
