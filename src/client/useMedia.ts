import { useCallback, useSyncExternalStore } from "react";

/** A touch keyboard: Enter adds a line there (MIPI-108). */
export const TOUCH_INPUT = "(pointer: coarse)";

/** Whether a media query matches, kept up to date; false where there is no screen (a test's server render). */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        const media = window.matchMedia(query);
        media.addEventListener("change", listener);
        return () => media.removeEventListener("change", listener);
      },
      [query],
    ),
    () => window.matchMedia(query).matches,
    () => false,
  );
}
