/**
 * One drag for every phone gesture (MIPI-168): a press that may become a drag along one axis, followed until it is let
 * go. Touch first, and the mouse for a narrow window on a desktop. React's `onTouchMove` can't stop the page
 * scrolling, so this listens itself.
 */
export interface Pan {
  readonly axis: "x" | "y";
  /** Whether a press here may start this drag. */
  readonly begin: (target: Element, x: number) => boolean;
  /** Asked once the press moved along the axis: false leaves it to scrolling. */
  readonly accept: (distance: number, target: Element) => boolean;
  readonly move: (distance: number) => void;
  /** `speed` is in px per ms, positive to the right or down; 0 once the finger rested, or the system took the touch. */
  readonly end: (distance: number, speed: number) => void;
  /** Clears a drag without committing its action when the caller is removed. */
  readonly cancel?: () => void;
}

/** How far a press moves before it is a drag. */
const SLOP = 8;
/** A finger still for this long before it lifts threw nothing. */
const REST_MS = 80;

/** Follows drags that start in `element`. The answer takes the listeners off. */
export function pan(element: HTMLElement, gesture: Pan): () => void {
  let start: { readonly x: number; readonly y: number; readonly target: Element } | undefined;
  let dragging = false;
  let distance = 0;
  let speed = 0;
  let last = 0;

  const finishCancelled = () => {
    const wasDragging = dragging;
    start = undefined;
    dragging = false;
    if (!wasDragging) return;
    if (gesture.cancel !== undefined) gesture.cancel();
    else gesture.end(distance, 0);
  };

  const down = (target: EventTarget | null, x: number, y: number): void => {
    if (dragging) finishCancelled();
    // Safari can name the text under the finger instead of its element.
    const element =
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    start = element !== null && gesture.begin(element, x) ? { x, y, target: element } : undefined;
  };

  const move = (event: Event, x: number, y: number): void => {
    if (start === undefined) return;
    const [along, across] =
      gesture.axis === "x" ? [x - start.x, y - start.y] : [y - start.y, x - start.x];
    const now = performance.now();
    if (!dragging) {
      if (Math.hypot(along, across) < SLOP) return;
      if (Math.abs(along) < Math.abs(across) * 1.2 || !gesture.accept(along, start.target)) {
        start = undefined;
        return;
      }
      dragging = true;
      distance = along;
      speed = 0;
      last = now;
    }
    if (event.cancelable) event.preventDefault();
    speed = speed * 0.4 + ((along - distance) / Math.max(1, now - last)) * 0.6;
    distance = along;
    last = now;
    gesture.move(distance);
  };

  const up = (cancelled: boolean): void => {
    const wasDragging = start !== undefined && dragging;
    start = undefined;
    dragging = false;
    if (!wasDragging) return;
    if (cancelled && gesture.cancel !== undefined) {
      gesture.cancel();
      return;
    }
    // The click a mouse makes as it lets go of a drag isn't a press on what is under it.
    const swallow = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, true), 50);
    gesture.end(distance, cancelled || performance.now() - last > REST_MS ? 0 : speed);
  };

  const listeners = new AbortController();
  const { signal } = listeners;
  element.addEventListener(
    "touchstart",
    (event) => {
      const touch = event.touches[0];
      // A second finger is a pinch: the drag ends where it is.
      if (event.touches.length === 1 && touch !== undefined)
        down(event.target, touch.clientX, touch.clientY);
      else up(true);
    },
    { passive: true, signal },
  );
  element.addEventListener(
    "touchmove",
    (event) => {
      const touch = event.touches[0];
      if (touch !== undefined) move(event, touch.clientX, touch.clientY);
    },
    { passive: false, signal },
  );
  element.addEventListener("touchend", () => up(false), { signal });
  element.addEventListener("touchcancel", () => up(true), { signal });
  element.addEventListener(
    "mousedown",
    (event) => {
      if (event.button === 0) down(event.target, event.clientX, event.clientY);
    },
    { signal },
  );
  window.addEventListener("mousemove", (event) => move(event, event.clientX, event.clientY), {
    signal,
  });
  window.addEventListener("mouseup", () => up(false), { signal });
  return () => {
    listeners.abort();
    finishCancelled();
  };
}
