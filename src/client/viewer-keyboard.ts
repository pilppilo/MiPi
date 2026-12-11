/**
 * The Workbench's Keyboard button (MIPI-118): a phone shows its on-screen keyboard only when a text box has focus, and
 * a browser viewer draws the page as a picture, so it has none of its own. A viewer that has a control for this names
 * it (`keyboardControl` on the backend); the button clicks that control inside the viewer, which is served from MiPi's
 * own origin. It runs in the tap's own handler: a phone opens the keyboard only for focus given during a tap.
 */

/** Whether this screen is a touch screen, where the viewer's keyboard control works (and the button is offered). */
export const touchScreen = (): boolean =>
  typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

/**
 * Clicks the viewer's keyboard control in `frame`. False when it can't be reached: the viewer hasn't loaded, or isn't
 * on MiPi's origin, or has no such control.
 */
export function openViewerKeyboard(frame: HTMLIFrameElement | null, control: string): boolean {
  let page: Document | null = null;
  try {
    page = frame?.contentDocument ?? null;
  } catch {
    // Another origin: nothing to reach.
    return false;
  }
  const button = page?.getElementById(control);
  if (button === null || button === undefined) return false;
  button.click();
  return true;
}
