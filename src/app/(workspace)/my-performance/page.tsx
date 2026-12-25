import { Suspense } from "react";
import { MyPerformanceGate } from "../_my-performance/gate";

export default function Page() {
  return (
    <Suspense fallback={null}>
      <MyPerformanceGate />
    </Suspense>
  );
}
