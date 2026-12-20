/**
 * The app's design: MiPi's own, or Modern, laid out the way AI apps look in late 2026. Each is a whole interface
 * (navigation, home, menu, message box), not a set of colours. Light and dark stay a separate choice.
 */
import { useSyncExternalStore } from "react";
import { useMedia } from "./useMedia.ts";
import { WIDE_LAYOUT } from "./marks.tsx";
import { webPlatform } from "./platform/web.ts";

export const STYLES = [
  { id: "mipi", label: "MiPi" },
  { id: "modern", label: "Modern" },
] as const;

export type StyleId = (typeof STYLES)[number]["id"];

const KEY = "mipi:style";

function cell<T>(initial: T) {
  const listeners = new Set<() => void>();
  let value = initial;
  return {
    set(next: T) {
      value = next;
      for (const listener of listeners) listener();
    },
    use: (): T =>
      useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => value,
        () => initial,
      ),
  };
}

const style = cell<StyleId>("mipi");
const panel = cell(true);
const hub = cell<boolean | number>(false);

/** The stored design. `first` is what a device that never chose gets; `only` ignores the choice. */
export function startStyle(first: StyleId = "mipi", only = false): void {
  const stored = only ? first : webPlatform.storage.get(KEY);
  const next = STYLES.find(({ id }) => id === stored)?.id ?? first;
  document.documentElement.dataset.style = next;
  style.set(next);
}

export function setStyle(next: StyleId): void {
  webPlatform.storage.set(KEY, next);
  document.documentElement.dataset.style = next;
  hub.set(false);
  style.set(next);
}

export const useStyle = style.use;
export const useModern = (): boolean => style.use() === "modern";

/** Modern's Bots tab, over the open conversation: false is closed, true its list, a number that bot's page. */
export const showHub = hub.set;
export const useHub = hub.use;

/** On a PC a bot's controls sit beside its chat. Whether they show. */
export const showPanel = panel.set;
export const usePanel = panel.use;
export const useWide = (): boolean => useMedia(WIDE_LAYOUT);
