import { Suspense } from "react";
import { redirect } from "next/navigation";

type Search = Promise<Record<string, string | string[] | undefined>>;

/** Old bookmarks: /briefs is now /submissions, with the same query. */
export async function BriefsRedirect({ searchParams }: { searchParams: Search }): Promise<never> {
  const query = new URLSearchParams();
  for (const [key, found] of Object.entries(await searchParams)) {
    for (const item of [found].flat()) {
      if (item !== undefined) query.append(key, item);
    }
  }
  redirect("/submissions" + (query.size ? "?" + query : ""));
}

export default function Page({ searchParams }: { searchParams: Search }) {
  return (
    <Suspense fallback={<p role="status">Opening submissions…</p>}>
      <BriefsRedirect searchParams={searchParams} />
    </Suspense>
  );
}
