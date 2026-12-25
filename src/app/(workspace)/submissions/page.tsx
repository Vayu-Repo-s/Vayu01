import { Suspense } from "react";
import { BriefsGate } from "../_briefs/gate";

export default function Page() {
  return (
    <Suspense fallback={null}>
      <BriefsGate />
    </Suspense>
  );
}
