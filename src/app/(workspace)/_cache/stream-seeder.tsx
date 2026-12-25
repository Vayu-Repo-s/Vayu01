"use client";

import { Suspense, use, useEffect, useRef } from "react";

function StreamConsumer<T>({
  promise,
  onData,
}: {
  promise: Promise<T | null>;
  onData: (data: T) => void;
}) {
  const value = use(promise);
  const onDataRef = useRef(onData);
  useEffect(() => {
    onDataRef.current = onData;
  });
  useEffect(() => {
    if (value !== null) onDataRef.current(value);
  }, [value]);
  return null;
}

/**
 * Consumes a streamed RSC data promise inside a non-blocking <Suspense>
 * boundary and delivers its resolved payload to the browser cache/view.
 * On null (server loader failed), does nothing so normal client fetch handles UX.
 */
export function StreamedCacheSeeder<T>({
  promise,
  onData,
}: {
  promise?: Promise<T | null> | null;
  onData: (data: T) => void;
}) {
  if (!promise) return null;
  return (
    <Suspense fallback={null}>
      <StreamConsumer promise={promise} onData={onData} />
    </Suspense>
  );
}
