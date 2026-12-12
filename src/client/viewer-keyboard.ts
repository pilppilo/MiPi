/**
 * The Workbench's Keyboard button (MIPI-118): a phone shows its on-screen keyboard only when a text box has focus, and
 * a browser viewer draws the page as a picture, so it has none of its own. A viewer that has a control for this names
 * it (`keyboard` on the backend); the button clicks that control inside the viewer, which is served from MiPi's own
 * origin. It runs in the tap's own handler: a phone opens the keyboard only for focus given during a tap.
 */
import type { BrowserView } from "../lib/browser.ts";

export type ViewerKeyboard = NonNullable<BrowserView["backends"][number]["keyboard"]>;

/**
 * Clicks the viewer's keyboard control in `frame`, once the viewer says it works (`readyClass` on its root element).
 * False when it can't be reached: the viewer is still loading or connecting, isn't on MiPi's origin, or has no such
 * control. A control clicked before the viewer wires it up does nothing, so it isn't clicked then.
 */
export function openViewerKeyboard(
  frame: HTMLIFrameElement | null,
  keyboard: ViewerKeyboard,
): boolean {
  let page: Document | null = null;
  try {
    page = frame?.contentDocument ?? null;
  } catch {
    // Another origin: nothing to reach.
    return false;
  }
  if (page?.documentElement.classList.contains(keyboard.readyClass) !== true) return false;
  const button = page.getElementById(keyboard.control);
  if (button === null) return false;
  button.click();
  return true;
}
