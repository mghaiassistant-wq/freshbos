import { useEffect, useState } from "react";
import { useBlocker, useRouter } from "@tanstack/react-router";

/**
 * Asks before leaving a page with unsaved changes: in-app navigation (a link, Back, Cancel) gets a
 * confirm, and closing or reloading the tab gets the browser's own prompt (#523). Changes to the
 * same page's search params are never blocked. Renders nothing; does nothing outside a router.
 */
export function UnsavedChangesGuard(props: { isDirty: () => boolean; message: string }) {
  const router = useRouter({ warn: false });
  return router ? <Guard {...props} /> : null;
}

function Guard({ isDirty, message }: { isDirty: () => boolean; message: string }) {
  useBlocker({
    shouldBlockFn: ({ current, next }) =>
      shouldBlockLeave(current.pathname, next.pathname, isDirty(), message),
    enableBeforeUnload: () => isDirty(),
  });
  return null;
}

/** True to stay on the page: there are unsaved changes, it's another page, and the person said no. */
export function shouldBlockLeave(
  currentPath: string,
  nextPath: string,
  dirty: boolean,
  message: string,
  confirm: (message: string) => boolean = (m) => window.confirm(m),
): boolean {
  if (!dirty || currentPath === nextPath) return false;
  return !confirm(message);
}

export type UnsavedChanges = {
  /** Records the form as it is now, once: call it on the first pointer or key press (captureProps). */
  markStart: () => void;
  /** The form differs from what was recorded, and no save is running. */
  isDirty: () => boolean;
  /**
   * Runs a save. While it runs, leaving isn't blocked (the save's own navigation away). A save that
   * resolves `true` counts the form as saved: it isn't dirty again until it changes, so the page it
   * leaves for never gets a stale "Leave this page?" while the old form is still on screen (#634).
   * Any other result (a save that failed and stayed) leaves the form dirty.
   */
  whileSaving: <T>(fn: () => T | Promise<T>) => Promise<T>;
  /** Forget the recorded form: the next interaction records it again (after a save that stays open). */
  reset: () => void;
  /** Spread on the form's root: records the form on the first interaction. */
  captureProps: { onPointerDownCapture: () => void; onKeyDownCapture: () => void };
};

/**
 * The tracking itself, outside React: `current()` reads the form's values as now (a JSON key).
 * useUnsavedChanges wraps it.
 */
export function createUnsavedChanges(current: () => string): UnsavedChanges {
  let baseline: string | null = null;
  let saving = false;
  const markStart = () => {
    if (baseline === null) baseline = current();
  };
  return {
    markStart,
    isDirty: () => !saving && baseline !== null && baseline !== current(),
    whileSaving: async (fn) => {
      saving = true;
      let saved = false;
      try {
        const result = await fn();
        saved = result === true;
        return result;
      } finally {
        // Saved: what's on screen is what was saved, even before the form's values catch up.
        if (saved) baseline = null;
        // After the navigation the save started has checked the guard.
        setTimeout(() => {
          saving = false;
        }, 0);
      }
    },
    reset: () => {
      baseline = null;
    },
    captureProps: { onPointerDownCapture: markStart, onKeyDownCapture: markStart },
  };
}

/**
 * Unsaved-changes tracking for a form (#539), the same way as the invoice editor (#523): the form's
 * values are recorded when the person first interacts with it (after it has loaded), and it is dirty
 * when the values on screen differ. Pair it with UnsavedChangesGuard.
 */
export function useUnsavedChanges(values: unknown): UnsavedChanges {
  const [{ box, tracker }] = useState(() => {
    const box = { key: "" };
    return { box, tracker: createUnsavedChanges(() => box.key) };
  });
  const key = JSON.stringify(values ?? null);
  useEffect(() => {
    box.key = key;
  }, [box, key]);
  return tracker;
}
