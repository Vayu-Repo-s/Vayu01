import { scheduleCancellable } from "@/lib/request-lifecycle";

export const WORKSPACE_PAUSED = "This workspace is currently paused. Contact your workspace owner to resume access.";

const OWNER_PAUSED = "Workspace writes are paused. Open Settings → Billing to restore write access.";
const subscribers = new Map<number, { isOwner: boolean; refresh: () => void }>();

export function pausedWriteMessage(isOwner = false) {
  return isOwner ? OWNER_PAUSED : WORKSPACE_PAUSED;
}

export function isBillingRequired(status: number, error?: { code?: string }) {
  return status === 402 && error?.code === "billing_required";
}

export function subscribeToPausedWrites(workspaceId: number, isOwner: boolean, refresh: () => void) {
  const subscriber = { isOwner, refresh };
  subscribers.set(workspaceId, subscriber);
  return () => {
    if (subscribers.get(workspaceId) === subscriber) subscribers.delete(workspaceId);
  };
}

export function notifyPausedWrite(url: string, workspaceId?: unknown) {
  const id = url.match(/^\/api\/workspaces\/(\d+)\//)?.[1] ?? workspaceId;
  const subscriber = subscribers.get(Number(id));
  subscriber?.refresh();
  return subscriber?.isOwner ?? false;
}

export function watchBillingRefresh(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  workspaceId: number,
  isOwner: boolean,
  read: (signal: AbortSignal) => Promise<unknown>,
) {
  let cancel: (() => void) | null = null;
  let followUp = false;
  let lastStarted = -Infinity;
  function retry() {
    if (cancel) {
      followUp = true;
      return;
    }
    lastStarted = Date.now();
    const settled = () => {
      cancel = null;
      if (followUp) {
        followUp = false;
        retry();
      }
    };
    cancel = scheduleCancellable(read, { onSuccess: settled, onError: settled });
  }
  function refreshOnFocus() {
    if (Date.now() - lastStarted >= 3_000) retry();
  }

  const unsubscribe = subscribeToPausedWrites(workspaceId, isOwner, retry);
  target.addEventListener("focus", refreshOnFocus);
  retry();
  return {
    retry,
    dispose() {
      cancel?.();
      unsubscribe();
      target.removeEventListener("focus", refreshOnFocus);
    },
  };
}
