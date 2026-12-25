/**
 * What the five approval cards are made of (MIPI-228): one flat frame with thin lines and one row per fact. The question
 * and when it expires come first, the buttons last. A warning is always a row of its own at full strength, with an amber
 * triangle: never small print.
 */
import { type ReactNode, useId, useState } from "react";
import { toolName } from "./names.ts";

/** The question, when it expires, and what it is about. */
export function CardHead({
  id,
  title,
  expiry,
  children,
}: {
  readonly id: string;
  readonly title: ReactNode;
  readonly expiry: string | undefined;
  readonly children?: ReactNode;
}) {
  return (
    <header className="approval-head">
      <h3 id={id}>{title}</h3>
      {expiry === undefined ? null : <span className="approval-expiry">{expiry}</span>}
      {children}
    </header>
  );
}

/** One fact: its name on the left, its value on the right. A long value wraps; it is never cut. */
export function CardRow({
  label,
  children,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="approval-row">
      <span className="approval-row-title">{label}</span>
      <span className="approval-row-value">{children}</span>
    </div>
  );
}

export function CardWarning({ children }: { readonly children: ReactNode }) {
  return (
    <p className="approval-warning" role="note">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.9}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 4l9 16H3zM12 10v4.5M12 17.2v.1" />
      </svg>
      <span>{children}</span>
    </p>
  );
}

function DownChevron({ open }: { readonly open: boolean }) {
  return (
    <svg
      className={open ? "approval-chevron approval-chevron--open" : "approval-chevron"}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 9.5l6 6 6-6" />
    </svg>
  );
}

/** A row that opens what is under it. What it holds stays in the page while closed, so a form still sends it. */
export function CardFold({
  label,
  value,
  open,
  onToggle,
  children,
}: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="approval-row"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
      >
        <span className="approval-row-title">{label}</span>
        <span className="approval-row-value">{value}</span>
        <DownChevron open={open} />
      </button>
      <div id={id} className="approval-fold" hidden={!open}>
        {children}
      </div>
    </>
  );
}

/** The call itself: its tool, where it runs, and its arguments in full once opened. */
export function CallDetails({
  tool,
  args,
  where,
}: {
  readonly tool: string;
  readonly args: string;
  readonly where?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const value = (
    <>
      <span title={tool}>{toolName(tool)}</span>
      {where === undefined ? null : ` · ${where}`}
    </>
  );
  // No arguments, or a tool that hides them: nothing to open.
  if (args === "{}") return <CardRow label="Details">{value}</CardRow>;
  return (
    <CardFold label="Details" value={value} open={open} onToggle={() => setOpen(!open)}>
      <pre className="approval-arguments">{args}</pre>
    </CardFold>
  );
}

export function CardError({ children }: { readonly children: string | undefined }) {
  return children === undefined ? null : (
    <p className="approval-error" role="alert">
      {children}
    </p>
  );
}

/** Whether a host has an international (punycode) label, which deserves a second look. */
export const isPunycode = (host: string): boolean =>
  host.split(".").some((label) => label.startsWith("xn--"));
