import { Suspense } from "react";
import { BriefsGate } from "../_briefs/gate";

export default function Page() {
  return (
    <Suspense fallback={<p role="status">Checking workspace…</p>}>
      <BriefsGate />
    </Suspense>
  );
}
