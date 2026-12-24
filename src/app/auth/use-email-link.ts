"use client";

import { useState, useSyncExternalStore } from "react";
import type { EmailLinkType } from "@/lib/auth/email-link";
import { createEmailLinkStore, type EmailLinkSnapshot } from "./email-link-store";

export function useEmailLink(
  type: EmailLinkType,
): EmailLinkSnapshot & { clear: (expectedGeneration?: number) => void } {
  const [store] = useState(() => createEmailLinkStore(type));
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getServerSnapshot,
  );
  return { ...snapshot, clear: store.clear };
}
