import { useState } from "react";

type Focusable = { focus: () => void };

/**
 * Returns focus to the button that opened an inline confirmation. That button is
 * unmounted while the confirmation shows, so it is focused when it mounts again.
 */
export function createFocusReturn() {
  let pending: string | null = null;
  return {
    /** Call from the confirmation's Cancel button. */
    cancel(key: string) {
      pending = key;
    },
    /** Ref callback for the button that opens the confirmation. */
    trigger(key: string) {
      return (element: Focusable | null) => {
        if (!element || pending !== key) return;
        pending = null;
        element.focus();
      };
    },
  };
}

export function useFocusReturn() {
  const [focusReturn] = useState(createFocusReturn);
  return focusReturn;
}
