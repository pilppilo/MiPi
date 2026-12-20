import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "./marks.tsx";
import { calm, pan } from "./pan.ts";
import { ChevronBackIcon } from "./settings-ui.tsx";

const LEAVE_MS = 300;
/** Open sheets, topmost last: Esc and the scaled screen behind follow them. */
const stack: symbol[] = [];

interface SheetProps {
  readonly label: string;
  /** `fit` is as tall as its content; `tall` nearly fills the screen and pushes the app back behind it. */
  readonly size?: "fit" | "tall";
  /** On a PC, opens above this control instead of in the middle. */
  readonly from?: DOMRect | undefined;
  readonly onClose: () => void;
  /** Esc goes back a page first, when there is one. */
  readonly onEscape?: () => boolean;
  readonly children: (close: (then?: () => void) => void) => ReactNode;
}

/** An iOS sheet: rises on a spring, follows the finger, and a flick or a long drag puts it away. */
export function Sheet({ label, size = "fit", from, onClose, onEscape, children }: SheetProps) {
  const panel = useRef<HTMLElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const leaving = useRef(false);
  const escape = useRef(onEscape);
  escape.current = onEscape;

  const close = (then?: () => void): void => {
    if (leaving.current) return;
    leaving.current = true;
    setOpen(false);
    panel.current?.style.removeProperty("translate");
    if (size === "tall") document.documentElement.classList.remove("has-tall-sheet");
    setTimeout(
      () => {
        onClose();
        then?.();
      },
      calm() ? 0 : LEAVE_MS,
    );
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  useLayoutEffect(() => {
    const id = Symbol(label);
    stack.push(id);
    const root = document.getElementById("root")!;
    const returnTo = document.activeElement as HTMLElement | null;
    returnTo?.blur();
    root.inert = true;
    // Read once so the browser starts the rise from below the screen.
    void panel.current?.offsetHeight;
    setOpen(true);
    if (size === "tall") document.documentElement.classList.add("has-tall-sheet");
    panel.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || stack.at(-1) !== id) return;
      if (document.querySelector("[data-choice-menu]")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!escape.current?.()) closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      stack.splice(stack.indexOf(id), 1);
      if (stack.length === 0) root.inert = false;
      if (size === "tall") document.documentElement.classList.remove("has-tall-sheet");
      if (returnTo?.isConnected) returnTo.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const sheet = panel.current!;
    return pan(sheet, {
      axis: "y",
      begin: (target) => !target.closest("input, textarea, [data-no-drag]"),
      accept: (distance, target) => {
        if (distance < 0) return false;
        // Inside a list, only from its very top: otherwise the list scrolls.
        for (let el: Element | null = target; el && el !== sheet; el = el.parentElement)
          if (el.scrollTop > 0) return false;
        sheet.classList.add("is-held");
        return true;
      },
      move: (distance) => {
        const down = Math.max(0, distance);
        sheet.style.translate = `0 ${down}px`;
        layer.current!.style.setProperty("--dim", String(1 - down / sheet.offsetHeight));
      },
      end: (distance, speed) => {
        sheet.classList.remove("is-held");
        layer.current!.style.removeProperty("--dim");
        if (distance > sheet.offsetHeight * 0.4 || (speed > 0.5 && distance > 20))
          closeRef.current();
        else sheet.style.removeProperty("translate");
      },
    });
  }, []);

  return createPortal(
    <div ref={layer} className={open ? "n-sheet-layer is-open" : "n-sheet-layer"}>
      <div className="n-dim" onClick={() => close()} />
      <section
        ref={panel}
        className={`n-sheet n-sheet--${size}${from === undefined ? "" : " n-sheet--from"}`}
        style={
          from === undefined
            ? undefined
            : ({
                "--x": `${from.left}px`,
                "--y": `${window.innerHeight - from.top}px`,
              } as CSSProperties)
        }
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
      >
        <span className="n-grabber" aria-hidden="true" />
        {children(close)}
      </section>
    </div>,
    document.body,
  );
}

/** A sheet's bar: a round button on the left, the title in the middle, an optional round action on the right. */
export function SheetBar({
  title,
  subtitle,
  back = false,
  onLeft,
  action,
}: {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly back?: boolean;
  readonly onLeft: () => void;
  readonly action?: ReactNode;
}) {
  return (
    <header className="n-bar">
      <button
        type="button"
        className="n-round"
        aria-label={back ? "Back" : "Close"}
        onClick={onLeft}
      >
        {back ? <ChevronBackIcon /> : <CloseIcon />}
      </button>
      <div className="n-bar-title">
        <h2>{title}</h2>
        {subtitle === undefined ? null : <p>{subtitle}</p>}
      </div>
      {action ?? <span />}
    </header>
  );
}
