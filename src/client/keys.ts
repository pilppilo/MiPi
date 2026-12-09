/** The chat's keyboard rules (MIPI-108, MIPI-129), as plain functions so they are tested without a DOM. */

interface Key {
  readonly key: string;
  /** A composition (IME) is open. Safari reports the key that ends one as 229 with this already false. */
  readonly isComposing: boolean;
  readonly keyCode: number;
}

const composing = ({ isComposing, keyCode }: Key): boolean => isComposing || keyCode === 229;

/**
 * Whether a key in the composer sends: Enter on a desktop, and Ctrl or Cmd+Enter anywhere. Shift+Enter is a new line,
 * and so is Enter on a touch keyboard, where the button sends.
 */
export function sendsMessage(
  event: Key & {
    readonly shiftKey: boolean;
    readonly altKey: boolean;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
  },
  touch: boolean,
): boolean {
  if (event.key !== "Enter" || composing(event)) return false;
  if (event.ctrlKey || event.metaKey) return true;
  return !touch && !event.shiftKey && !event.altKey;
}

/**
 * Whether a key opens or closes the quick switcher (MIPI-131): Ctrl+K, or Cmd+K on a Mac, from anywhere. Not with
 * Shift or Alt (other shortcuts), not while composing, and not held down, where it would flicker.
 */
export function togglesSwitcher(
  event: Key & {
    readonly shiftKey: boolean;
    readonly altKey: boolean;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
    readonly repeat: boolean;
  },
): boolean {
  if (event.key.toLowerCase() !== "k" || composing(event) || event.repeat) return false;
  return (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
}

/** The quick switcher's shortcut as a hint shows it: ⌘K on Apple's systems, Ctrl K elsewhere. */
export const switcherShortcut = (userAgent: string): "⌘K" | "Ctrl K" =>
  /Mac|iPhone|iPad|iPod/.test(userAgent) ? "⌘K" : "Ctrl K";

/**
 * What Escape does: closes the topmost open layer, or stops the reply when nothing is open. Nothing while composing,
 * once something else handled the key, while it is held down (one press would close a panel, then stop the reply), or
 * in a field other than the composer, where it belongs to the field (an open picker) and a form would be lost.
 */
export function escapeTarget<Layer extends string>(
  event: Key & { readonly defaultPrevented: boolean; readonly repeat: boolean },
  otherField: boolean,
  openLayers: readonly Layer[],
): Layer | "stop" | undefined {
  if (event.key !== "Escape" || composing(event) || event.defaultPrevented || event.repeat)
    return undefined;
  if (otherField) return undefined;
  return openLayers[0] ?? "stop";
}
