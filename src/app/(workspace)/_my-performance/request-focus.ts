export type AvatarControl = "upload" | "generate";

/** Marks the element that wraps the avatar actions. */
export const avatarControls = "[data-avatar-actions]";

type FocusEventLike = { target?: unknown; key?: string };
type FocusDocument = {
  activeElement: unknown;
  body: unknown;
  addEventListener(type: string, listener: (event: FocusEventLike) => void): void;
  removeEventListener(type: string, listener: (event: FocusEventLike) => void): void;
};
type Focusable = { disabled: boolean; focus: () => void };

function isAvatarControl(target: unknown) {
  return (
    typeof target === "object" &&
    target !== null &&
    "closest" in target &&
    typeof target.closest === "function" &&
    Boolean(target.closest(avatarControls))
  );
}

/**
 * Remembers which button to give focus back to after an avatar request, which
 * disables or unmounts the focused button. It lives outside the component so it
 * survives a remount, and is dropped as soon as the user goes somewhere else.
 */
export function createRequestFocus() {
  let pending: { workspace: number; control: AvatarControl; settled: boolean } | null = null;
  let detach: (() => void) | undefined;
  let version = 0;
  const subscribers = new Set<() => void>();

  function forget() {
    pending = null;
    detach?.();
    detach = undefined;
  }

  return {
    forget,
    /** Call when the request starts. */
    start(doc: FocusDocument, workspace: number, control: AvatarControl) {
      forget();
      pending = { workspace, control, settled: false };
      const listeners: Record<string, (event: FocusEventLike) => void> = {
        focusin: (event) => {
          if (!isAvatarControl(event.target)) forget();
        },
        keydown: (event) => {
          if (event.key === "Tab") forget();
        },
        pointerdown: forget,
      };
      for (const [type, listener] of Object.entries(listeners)) doc.addEventListener(type, listener);
      detach = () => {
        for (const [type, listener] of Object.entries(listeners)) doc.removeEventListener(type, listener);
      };
    },
    /** Call when the request ends, however it ends. */
    settle() {
      if (!pending) return;
      pending.settled = true;
      version++;
      subscribers.forEach((notify) => notify());
    },
    /** Safe to call after any render: it only acts when focus has dropped to the page. */
    restore(doc: FocusDocument, workspace: number, buttons: Record<AvatarControl, Focusable | null>) {
      if (!pending?.settled || pending.workspace !== workspace) return;
      if (doc.activeElement && doc.activeElement !== doc.body) return;
      const button = buttons[pending.control];
      if (button && !button.disabled) button.focus();
    },
    subscribe(notify: () => void) {
      subscribers.add(notify);
      return () => {
        subscribers.delete(notify);
      };
    },
    version: () => version,
  };
}
