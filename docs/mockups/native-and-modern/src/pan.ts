/** One drag helper for every gesture: the drawer, sheets and swipe-back. Touch on a phone, the mouse in a preview. */
export interface Pan {
  readonly axis: "x" | "y";
  /** Whether a press here may start this gesture. */
  readonly begin: (target: Element, x: number, y: number) => boolean;
  /** Asked once, when the drag's direction is known: false leaves it to scrolling. */
  readonly accept: (distance: number, target: Element) => boolean;
  readonly move: (distance: number) => void;
  /** `speed` is in px per ms, positive right or down. */
  readonly end: (distance: number, speed: number) => void;
}

const SLOP = 8;

export function pan(element: HTMLElement | Document, gesture: Pan): () => void {
  let start: { x: number; y: number; target: Element } | undefined;
  let active = false;
  let distance = 0;
  let speed = 0;
  let last = 0;

  const down = (target: EventTarget | null, x: number, y: number) => {
    active = false;
    start = target instanceof Element && gesture.begin(target, x, y) ? { x, y, target } : undefined;
  };
  const move = (event: Event, x: number, y: number) => {
    if (!start) return;
    const dx = x - start.x;
    const dy = y - start.y;
    const along = gesture.axis === "x" ? dx : dy;
    const across = gesture.axis === "x" ? dy : dx;
    const now = performance.now();
    if (!active) {
      if (Math.hypot(dx, dy) < SLOP) return;
      if (Math.abs(along) < Math.abs(across) * 1.2 || !gesture.accept(along, start.target)) {
        start = undefined;
        return;
      }
      active = true;
      distance = along;
      speed = 0;
      last = now;
    }
    if (event.cancelable) event.preventDefault();
    const step = (along - distance) / Math.max(1, now - last);
    speed = speed * 0.4 + step * 0.6;
    distance = along;
    last = now;
    gesture.move(distance);
  };
  const up = (cancelled: boolean) => {
    if (!start) return;
    start = undefined;
    if (!active) return;
    active = false;
    // A finger that stopped before lifting has no speed.
    gesture.end(distance, cancelled || performance.now() - last > 80 ? 0 : speed);
    // The click that follows a mouse drag isn't a tap.
    const swallow = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, true), 60);
  };

  const touchStart = (e: TouchEvent) => {
    if (e.touches.length === 1) down(e.target, e.touches[0]!.clientX, e.touches[0]!.clientY);
    else up(true);
  };
  const touchMove = (e: TouchEvent) => move(e, e.touches[0]!.clientX, e.touches[0]!.clientY);
  const touchEnd = () => up(false);
  const touchCancel = () => up(true);
  const mouseDown = (e: MouseEvent) => e.button === 0 && down(e.target, e.clientX, e.clientY);
  const mouseMove = (e: MouseEvent) => move(e, e.clientX, e.clientY);

  const on = element as HTMLElement;
  on.addEventListener("touchstart", touchStart, { passive: true });
  on.addEventListener("touchmove", touchMove, { passive: false });
  on.addEventListener("touchend", touchEnd);
  on.addEventListener("touchcancel", touchCancel);
  on.addEventListener("mousedown", mouseDown);
  window.addEventListener("mousemove", mouseMove);
  window.addEventListener("mouseup", touchEnd);
  return () => {
    on.removeEventListener("touchstart", touchStart);
    on.removeEventListener("touchmove", touchMove);
    on.removeEventListener("touchend", touchEnd);
    on.removeEventListener("touchcancel", touchCancel);
    on.removeEventListener("mousedown", mouseDown);
    window.removeEventListener("mousemove", mouseMove);
    window.removeEventListener("mouseup", touchEnd);
  };
}

export const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
