import { Suspense } from "react";
import { OwnerAnalytics } from "../../_analytics/owner";
export default function Page({ params }: { params: Promise<{ editorId: string }> }) {
  return (
    <Suspense fallback={<p role="status">Opening editor…</p>}>
      <OwnerAnalytics params={params} />
    </Suspense>
  );
}
