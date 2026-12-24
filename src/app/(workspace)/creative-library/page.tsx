import { Suspense } from "react";
import { CreativeLibraryGate } from "../_creative-library/gate";

export default function Page() {
  return (
    <Suspense fallback={<p role="status">Checking workspace…</p>}>
      <CreativeLibraryGate />
    </Suspense>
  );
}
