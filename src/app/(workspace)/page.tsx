import { Suspense } from "react";
import { OverviewGate } from "./_overview/gate";

export default function Page() {
  return (
    <Suspense fallback={<p role="status" className="p-8 text-sm text-muted-foreground">Opening overview…</p>}>
      <OverviewGate />
    </Suspense>
  );
}
