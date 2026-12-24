import { Suspense } from "react";
import { LeaderboardGate } from "../_leaderboard/gate";

export default function Page() {
  return (
    <Suspense fallback={<p role="status">Opening leaderboard…</p>}>
      <LeaderboardGate />
    </Suspense>
  );
}
