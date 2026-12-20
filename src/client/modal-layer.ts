import { type RefObject, useLayoutEffect, useEffectEvent } from "react";
import { togglesSwitcher } from "./keys.ts";

interface Layer {
  readonly element: HTMLElement;
  readonly focus: HTMLElement;
  from: Element | null;
  readonly escape: () => void;
}
const layers: Layer[] = [];
let rootWasInert = false;

function onKey(event: KeyboardEvent): void {
  const top = layers.at(-1);
  if (top === undefined) return;
  if (togglesSwitcher(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
  if (document.querySelector("[data-choice-menu]") !== null) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (!event.repeat) top.escape();
}

/** All phone modal layers are portaled outside the app and share keyboard and focus ownership. */
export function useModalLayer(
  ref: RefObject<HTMLElement | null>,
  onEscape: () => void,
  { focus, enabled = true }: { focus?: RefObject<HTMLElement | null>; enabled?: boolean } = {},
): void {
  const escape = useEffectEvent(onEscape);
  useLayoutEffect(() => {
    if (!enabled || ref.current === null) return;
    const root = document.getElementById("root");
    const entry: Layer = {
      element: ref.current,
      focus: focus?.current ?? ref.current,
      from: document.activeElement,
      escape: () => escape(),
    };
    if (entry.from instanceof HTMLElement) entry.from.blur();
    const behind = layers.at(-1);
    if (behind !== undefined) behind.element.inert = true;
    else {
      rootWasInert = root?.inert ?? false;
      if (root !== null) root.inert = true;
      window.addEventListener("keydown", onKey, true);
    }
    layers.push(entry);
    entry.focus.focus({ preventScroll: true });
    return () => {
      const index = layers.indexOf(entry);
      const above = layers[index + 1];
      layers.splice(index, 1);
      if (above !== undefined) {
        if (entry.element.contains(above.from)) above.from = entry.from;
        return;
      }
      const top = layers.at(-1);
      if (top !== undefined) top.element.inert = false;
      else {
        if (root !== null) root.inert = rootWasInert;
        window.removeEventListener("keydown", onKey, true);
      }
      if (
        entry.from instanceof HTMLElement &&
        entry.from.isConnected &&
        entry.from.closest("[inert]") === null
      )
        entry.from.focus({ preventScroll: true });
      else top?.focus.focus({ preventScroll: true });
    };
  }, [enabled, ref, focus]);
}
