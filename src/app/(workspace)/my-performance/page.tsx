import { Suspense } from "react";
import { MyPerformanceGate } from "../_my-performance/gate";

export default function Page() {
  return (
    <Suspense fallback={<p role="status">Checking workspace…</p>}>
      <MyPerformanceGate />
    </Suspense>
  );
}
