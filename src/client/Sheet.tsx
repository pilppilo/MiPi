/**
 * A phone's sheet (MIPI-168): it rises over the dimmed app, follows the finger, and a flick or a long drag puts it
 * away. While one is open the app behind it is inert and Esc closes the topmost sheet only. Drawn outside `#root`, so
 * making the app inert leaves the sheet alone.
 */
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { togglesSwitcher } from "./keys.ts";
import { CloseIcon } from "./marks.tsx";
import { pan } from "./pan.ts";
import "./sheet.css";

/** As long as the way down in `sheet.css`. */
const LEAVE_MS = 260;

/** The open sheets, topmost last. */
const open: { layer: HTMLElement; from: Element | null }[] = [];

const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Whether a list between the press and the sheet is scrolled: the drag is then the list's. */
function scrolledInside(target: Element, sheet: Element): boolean {
  for (let at: Element | null = target; at !== null && at !== sheet; at = at.parentElement)
    if (at.scrollTop > 0) return true;
  return false;
}

export function Sheet({
  title,
  subtitle,
  onClose,
  children,
}: {
  readonly title: string;
  /** What the sheet is about: the bot's name. */
  readonly subtitle?: string | undefined;
  /** Called once the sheet is off the screen. */
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const dimRef = useRef<HTMLDivElement>(null);
  const [risen, setRisen] = useState(false);
  const leavingRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const close = useEffectEvent((): void => {
    if (leavingRef.current !== undefined) return;
    setRisen(false);
    panelRef.current?.style.removeProperty("translate");
    dimRef.current?.style.removeProperty("opacity");
    leavingRef.current = setTimeout(() => onClose(), reducedMotion() ? 0 : LEAVE_MS);
  });

  useLayoutEffect(() => {
    const app = document.getElementById("root");
    const from = document.activeElement;
    const entry = { layer: layerRef.current!, from };
    // Puts a screen keyboard away before the sheet rises over it.
    if (from instanceof HTMLElement) from.blur();
    const behind = open.at(-1);
    if (behind !== undefined) behind.layer.inert = true;
    open.push(entry);
    if (app !== null) app.inert = true;
    const panel = panelRef.current!;
    // Laid out once below the screen, so the rise has somewhere to start.
    void panel.offsetHeight;
    setRisen(true);
    panel.focus({ preventScroll: true });

    // Before the app's own listener, and a choice menu in the sheet takes the first Esc for itself.
    const onKey = (event: KeyboardEvent): void => {
      if (open.at(-1) !== entry) return;
      if (togglesSwitcher(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector("[data-choice-menu]") !== null) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      clearTimeout(leavingRef.current);
      const index = open.indexOf(entry);
      const above = open[index + 1];
      open.splice(index, 1);
      if (above !== undefined) {
        if (entry.layer.contains(above.from)) above.from = entry.from;
        return;
      }
      const top = open.at(-1);
      if (top !== undefined) top.layer.inert = false;
      else if (app !== null) app.inert = false;
      if (entry.from instanceof HTMLElement && entry.from.isConnected)
        entry.from.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const panel = panelRef.current!;
    return pan(panel, {
      axis: "y",
      begin: (target) => target.closest("input, textarea, [data-own-drag]") === null,
      accept: (distance, target) => {
        if (leavingRef.current !== undefined) return false;
        if (distance < 0 || scrolledInside(target, panel)) return false;
        panel.classList.add("is-held");
        return true;
      },
      move: (distance) => {
        // Esc may close it under the finger.
        if (leavingRef.current !== undefined) return;
        const down = Math.max(0, distance);
        panel.style.translate = `0 ${down}px`;
        if (dimRef.current !== null)
          dimRef.current.style.opacity = String(1 - down / Math.max(1, panel.offsetHeight));
      },
      end: (distance, speed) => {
        panel.classList.remove("is-held");
        if (leavingRef.current !== undefined) return;
        if (distance > panel.offsetHeight * 0.4 || (speed > 0.5 && distance > 20)) {
          close();
          return;
        }
        panel.style.removeProperty("translate");
        dimRef.current?.style.removeProperty("opacity");
      },
    });
  }, []);

  return createPortal(
    <div ref={layerRef} className={risen ? "phone-sheet-layer is-risen" : "phone-sheet-layer"}>
      <div ref={dimRef} className="phone-sheet-dim" onClick={() => close()} />
      <section
        ref={panelRef}
        className="phone-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={subtitle === undefined ? title : `${title}, ${subtitle}`}
        tabIndex={-1}
      >
        <header className="phone-sheet-bar">
          <button className="phone-round" type="button" aria-label="Close" onClick={() => close()}>
            <CloseIcon />
          </button>
          <div className="phone-sheet-title">
            <h2>{title}</h2>
            {subtitle === undefined ? null : <p>{subtitle}</p>}
          </div>
        </header>
        {children}
      </section>
    </div>,
    document.body,
  );
}
