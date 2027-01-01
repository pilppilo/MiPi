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
import { useBotColors } from "./chat-colors.ts";
import { CloseIcon } from "./marks.tsx";
import { ChevronBackIcon } from "./settings-ui.tsx";
import { useModalLayer } from "./modal-layer.ts";
import { pan } from "./pan.ts";
import "./sheet.css";

/** As long as the way down in `sheet.css`. */
const LEAVE_MS = 260;

let tallCount = 0;

const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Whether a list between the press and the sheet is scrolled: the drag is then the list's. */
function scrolledInside(target: Element, sheet: Element): boolean {
  for (let at: Element | null = target; at !== null && at !== sheet; at = at.parentElement)
    if (at.scrollTop > 0) return true;
  return false;
}

export type CloseSheet = (then?: () => void) => void;

export function Sheet({
  title,
  subtitle,
  onClose,
  onEscape,
  size = "fit",
  back,
  action,
  bar = true,
  canDismiss,
  children,
}: {
  readonly title: string;
  /** False when the content draws its own: pages that slide bring theirs, and a question needs none. */
  readonly bar?: boolean;
  readonly size?: "fit" | "tall";
  readonly onEscape?: () => boolean;
  /** A request already sent must settle before the owner can dismiss its sheet. */
  readonly canDismiss?: () => boolean;
  readonly back?: () => void;
  readonly action?: ReactNode;
  /** What the sheet is about: the bot's name. */
  readonly subtitle?: string | undefined;
  /** Called once the sheet is off the screen. */
  readonly onClose: () => void;
  /** Given as a function, it can put the sheet away as ✕ does; `then` runs once it is off the screen. */
  readonly children: ReactNode | ((close: CloseSheet) => ReactNode);
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const dimRef = useRef<HTMLDivElement>(null);
  const [risen, setRisen] = useState(false);
  const botColors = useBotColors();
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const leavingRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const releaseTall = useRef<(() => void) | undefined>(undefined);

  const close: CloseSheet = (then) => {
    const panel = panelRef.current;
    if (panel === null || leavingRef.current !== undefined || canDismiss?.() === false) return;
    panel.inert = true;
    setRisen(false);
    // The app behind comes forward as the sheet goes down, not after it.
    releaseTall.current?.();
    panelRef.current?.style.removeProperty("translate");
    dimRef.current?.style.removeProperty("opacity");
    leavingRef.current = setTimeout(
      () => {
        onCloseRef.current();
        then?.();
      },
      reducedMotion() ? 0 : LEAVE_MS,
    );
  };
  const letGo = useEffectEvent(() => close());
  const mayDismiss = useEffectEvent(() => canDismiss?.() !== false);

  const escape = useEffectEvent(() => {
    if (leavingRef.current === undefined && canDismiss?.() !== false && onEscape?.() !== true)
      close();
  });
  useModalLayer(layerRef, escape, { focus: panelRef });

  useLayoutEffect(() => {
    const panel = panelRef.current!;
    void panel.offsetHeight;
    setRisen(true);
    return () => clearTimeout(leavingRef.current);
  }, []);

  useLayoutEffect(() => {
    if (size !== "tall") return;
    tallCount++;
    document.documentElement.classList.add("has-tall-sheet");
    releaseTall.current = () => {
      releaseTall.current = undefined;
      if (--tallCount === 0) document.documentElement.classList.remove("has-tall-sheet");
    };
    return () => releaseTall.current?.();
  }, [size]);

  useEffect(() => {
    const panel = panelRef.current!;
    return pan(panel, {
      axis: "y",
      begin: (target) => target.closest("input, textarea, [data-own-drag]") === null,
      accept: (distance, target) => {
        if (leavingRef.current !== undefined || !mayDismiss()) return false;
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
      cancel: () => {
        panel.classList.remove("is-held");
        panel.style.removeProperty("translate");
        dimRef.current?.style.removeProperty("opacity");
      },
      end: (distance, speed) => {
        panel.classList.remove("is-held");
        if (leavingRef.current !== undefined) return;
        if (
          mayDismiss() &&
          (distance > panel.offsetHeight * 0.4 || (speed > 0.5 && distance > 20))
        ) {
          letGo();
          return;
        }
        panel.style.removeProperty("translate");
        dimRef.current?.style.removeProperty("opacity");
      },
    });
  }, []);

  return createPortal(
    <div
      ref={layerRef}
      className={risen ? "phone-sheet-layer is-risen" : "phone-sheet-layer"}
      {...botColors}
    >
      <div ref={dimRef} className="phone-sheet-dim" onClick={() => close()} />
      <section
        ref={panelRef}
        className={`phone-sheet phone-sheet--${size}`}
        role="dialog"
        aria-modal="true"
        aria-label={subtitle === undefined ? title : `${title}, ${subtitle}`}
        tabIndex={-1}
      >
        {bar ? (
          <SheetBar
            title={title}
            subtitle={subtitle}
            back={back !== undefined}
            onClose={back ?? (() => close())}
            action={action}
          />
        ) : null}
        {typeof children === "function" ? children(close) : children}
      </section>
    </div>,
    document.body,
  );
}

export function SheetBar({
  title,
  subtitle,
  back = false,
  closeDisabled = false,
  onClose,
  action,
}: {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly back?: boolean;
  readonly closeDisabled?: boolean;
  readonly onClose: () => void;
  readonly action?: ReactNode;
}) {
  return (
    <header className="phone-sheet-bar">
      <button
        className="phone-round"
        type="button"
        aria-label={back ? "Back" : "Close"}
        disabled={closeDisabled}
        onClick={onClose}
      >
        {back ? <ChevronBackIcon /> : <CloseIcon />}
      </button>
      <div className="phone-sheet-title">
        {title === "" ? null : <h2>{title}</h2>}
        {subtitle === undefined ? null : <p>{subtitle}</p>}
      </div>
      {action}
    </header>
  );
}
