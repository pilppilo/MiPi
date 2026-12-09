/**
 * The building blocks of Settings, the Workbench and the forms (MIPI-130, `docs/web-redesign.md` "The building
 * blocks"): soft filled groups with no outline, one-line rows with the value on the right, fields without boxes, pills
 * and a segmented control. Every screen in Settings is made of these, so they look and behave the same everywhere.
 * The look lives in `settings.css`; the phone sizes come from its touch rules, not from props.
 */
import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  useId,
  useState,
} from "react";

const icon = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.6,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

/** A row's line icon: drawn on the 24 grid, `18px` on a desktop and `22px` on a phone (`settings.css`). */
export function RowIcon({ d }: { readonly d: string }) {
  return (
    <svg {...icon} className="ui-icon">
      <path d={d} />
    </svg>
  );
}

/** The paths of Settings' own icons, as drawn on MIPI-130. */
export const ICONS = {
  general: "M4 7h10M18 7h2M4 17h4M12 17h8M14 4v6M8 14v6",
  models: "M8 8h8v8H8zM5 10h3M5 14h3M16 10h3M16 14h3M10 5v3M14 5v3M10 16v3M14 16v3",
  vault: "M6 11h12v9H6zM9 11V8a3 3 0 0 1 6 0v3",
  usage: "M12 5a8 8 0 1 0 0 16a8 8 0 1 0 0-16zM12 13l3-4",
  diagnostics: "M3 12h4l2-6 4 12 2-6h6",
  archived: "M4 5h16v4H4zM5 9v10h14V9M10 13h4",
  theme: "M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16zM12 4v16",
  trash: "M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12",
} as const;

/** `›`: the row opens a page. */
export function Chevron() {
  return (
    <svg {...icon} strokeWidth={2} className="ui-chevron">
      <path d="m9 5 7 7-7 7" />
    </svg>
  );
}

/** `‹`: back one page. */
export function ChevronBackIcon() {
  return (
    <svg {...icon} strokeWidth={2} className="ui-back-icon">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}

/** `⌃⌄`: the row is a choice. */
export function ChoiceMark() {
  return (
    <svg
      viewBox="0 0 12 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="ui-choice-mark"
    >
      <path d="M3 6l3-3 3 3M3 10l3 3 3-3" />
    </svg>
  );
}

/** A caption above a group: sentence case, never uppercase. */
export function Caption({ id, children }: { readonly id?: string; readonly children: ReactNode }) {
  return (
    <h3 id={id} className="ui-caption">
      {children}
    </h3>
  );
}

/** A footnote below a group: what a setting does, never a heading. */
export function Footnote({
  children,
  tone,
  role,
}: {
  readonly children: ReactNode;
  readonly tone?: "danger";
  readonly role?: "alert" | "status";
}) {
  return (
    <p
      className={tone === "danger" ? "ui-footnote ui-footnote--danger" : "ui-footnote"}
      role={role}
    >
      {children}
    </p>
  );
}

/**
 * A group: rows on the `--group` fill, with an optional caption above and footnote below. `plain` groups hold free
 * content (a meter, a table, a line of text) with the group's padding instead of rows.
 */
export function Group({
  caption,
  footnote,
  label,
  plain = false,
  danger = false,
  className,
  children,
}: {
  readonly caption?: ReactNode;
  readonly footnote?: ReactNode;
  /** Names the group for a screen reader when it has no caption. */
  readonly label?: string;
  readonly plain?: boolean;
  /** The destructive group at the bottom of a page, `28px` below the rest. */
  readonly danger?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const captionId = useId();
  const classes = [
    "ui-group",
    plain ? "ui-group--plain" : "",
    danger ? "ui-group--danger" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <>
      {caption === undefined ? null : <Caption id={captionId}>{caption}</Caption>}
      <div
        className={classes}
        role="group"
        aria-labelledby={caption === undefined ? undefined : captionId}
        aria-label={caption === undefined ? label : undefined}
      >
        {children}
      </div>
      {footnote === undefined ? null : <Footnote>{footnote}</Footnote>}
    </>
  );
}

type Tone = "danger" | "waiting" | undefined;

const toneClass = (base: string, tone: Tone): string =>
  tone === undefined ? base : `${base} ${base}--${tone}`;

/** A row's text: its title, and an optional second line under it. */
function RowText({
  title,
  detail,
  detailTone,
}: {
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly detailTone?: Tone;
}) {
  if (detail === undefined || detail === null || detail === "") {
    return <span className="ui-row-title">{title}</span>;
  }
  return (
    <span className="ui-row-text">
      <span className="ui-row-title">{title}</span>
      <small className={toneClass("ui-row-detail", detailTone)}>{detail}</small>
    </span>
  );
}

/** The value on the right of a row: muted, one line. */
export function Value({ children, tone }: { readonly children: ReactNode; readonly tone?: Tone }) {
  return <span className={toneClass("ui-value", tone)}>{children}</span>;
}

/** A status dot before a value: working, failing, waiting or off. */
export function Dot({ state }: { readonly state: "ok" | "error" | "waiting" | "off" | "live" }) {
  return <span className={`ui-dot ui-dot--${state}`} aria-hidden="true" />;
}

interface RowLook {
  readonly icon?: string;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly detailTone?: Tone;
  readonly value?: ReactNode;
  readonly valueTone?: Tone;
}

const rowClass = (icon: string | undefined, extra?: string): string =>
  ["ui-row", icon === undefined ? "ui-row--plain" : "", extra ?? ""].filter(Boolean).join(" ");

/** A row that only shows: a title, maybe a second line, a value, and anything trailing (a pill). */
export function InfoRow({
  icon,
  title,
  detail,
  detailTone,
  value,
  valueTone,
  children,
}: RowLook & { readonly children?: ReactNode }) {
  return (
    <div className={rowClass(icon)}>
      {icon === undefined ? null : <RowIcon d={icon} />}
      <RowText title={title} detail={detail} detailTone={detailTone} />
      {value === undefined ? null : <Value tone={valueTone}>{value}</Value>}
      {children}
    </div>
  );
}

/** A row that opens a page: the whole row is the button, with `›` at the end. */
export function NavRow({
  icon,
  title,
  detail,
  detailTone,
  value,
  valueTone,
  label,
  disabled,
  current,
  onClick,
}: RowLook & {
  /** The accessible name, when the visible text isn't enough on its own. */
  readonly label?: string;
  readonly disabled?: boolean;
  /** The section shown, in a list of sections. */
  readonly current?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={rowClass(icon, "ui-row--button")}
      aria-label={label}
      aria-current={current === true ? "page" : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      {icon === undefined ? null : <RowIcon d={icon} />}
      <RowText title={title} detail={detail} detailTone={detailTone} />
      {value === undefined ? null : <Value tone={valueTone}>{value}</Value>}
      <Chevron />
    </button>
  );
}

/**
 * A choice: a native `<select>` styled as the row's value, so a phone and a screen reader get their own menu. The
 * label is the row's title; `⌃⌄` marks it.
 */
export function ChoiceRow({
  icon,
  title,
  detail,
  children,
  ...select
}: Omit<RowLook, "value" | "valueTone"> &
  Omit<SelectHTMLAttributes<HTMLSelectElement>, "title"> & { readonly children: ReactNode }) {
  return (
    <label className={rowClass(icon, "ui-row--choice")}>
      {icon === undefined ? null : <RowIcon d={icon} />}
      <RowText title={title} detail={detail} />
      <span className="ui-choice">
        <select className="ui-select" {...select}>
          {children}
        </select>
        <ChoiceMark />
      </span>
    </label>
  );
}

/** A choice row around a select made elsewhere (a model picker): the select takes `ui-select`. */
export function ChoiceShell({
  title,
  htmlFor,
  children,
}: {
  readonly title: ReactNode;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <label className="ui-row ui-row--plain ui-row--choice" htmlFor={htmlFor}>
      <span className="ui-row-title">{title}</span>
      <span className="ui-choice">
        {children}
        <ChoiceMark />
      </span>
    </label>
  );
}

/** A switch: the whole row toggles it (`role="switch"` on the row). */
export function SwitchRow({
  icon,
  title,
  detail,
  detailTone,
  checked,
  disabled,
  onChange,
}: Omit<RowLook, "value" | "valueTone"> & {
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={rowClass(icon, "ui-row--button ui-row--switch")}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      {icon === undefined ? null : <RowIcon d={icon} />}
      <RowText title={title} detail={detail} detailTone={detailTone} />
      <span className={checked ? "ui-switch ui-switch--on" : "ui-switch"} aria-hidden="true" />
    </button>
  );
}

/**
 * A field: a short key on the left, then the control filling the rest with no box of its own. The control is the
 * child (an `<input>`, a `<textarea>`), so each form keeps its own names, values and checks.
 */
export function FieldRow({
  label,
  children,
  htmlFor,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
  readonly htmlFor?: string;
}) {
  return (
    <label className="ui-row ui-row--plain ui-field" htmlFor={htmlFor}>
      <span className="ui-key">{label}</span>
      {children}
    </label>
  );
}

/**
 * A tick in a list (the bots that may use a secret, the sites already approved): the row is the checkbox's label, and
 * the tick shows on the right while it is checked. A real checkbox, so the form reads it by name.
 */
export function CheckRow({
  title,
  detail,
  ...input
}: {
  readonly title: ReactNode;
  readonly detail?: ReactNode;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "title">) {
  return (
    <label className="ui-row ui-row--plain ui-row--check">
      <RowText title={title} detail={detail} />
      <input type="checkbox" className="ui-check-input" {...input} />
      <svg {...icon} strokeWidth={2.2} className="ui-check-mark">
        <path d="M5 12l5 5 9-10" />
      </svg>
    </label>
  );
}

/**
 * A strip in a group: something went wrong (the model list failed, the Vault is locked) or needs saying, with the one
 * thing to do about it.
 */
export function Notice({
  tone,
  role,
  action,
  children,
}: {
  readonly tone?: "danger" | "waiting";
  readonly role?: "alert" | "status";
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="ui-group ui-notice" role={role}>
      {tone === undefined ? null : <Dot state={tone === "danger" ? "error" : "waiting"} />}
      <span className="ui-notice-text">{children}</span>
      {action}
    </div>
  );
}

/** A field that shows a value it won't give back (a key, a password), with a link to replace it. */
export function MaskedRow({
  label,
  value,
  action,
  onAction,
  disabled,
}: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly action: string;
  readonly onAction: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <div className="ui-row ui-row--plain ui-field">
      <span className="ui-key">{label}</span>
      <span
        className={
          typeof value === "string" && /^•+$/.test(value)
            ? "ui-masked ui-masked--dots"
            : "ui-masked"
        }
      >
        {value}
      </span>
      <button type="button" className="ui-link" disabled={disabled} onClick={onAction}>
        {action}
      </button>
    </div>
  );
}

/** "Add provider", "Add login": link-coloured text, the last row of the group it adds to. */
export function ActionRow({
  children,
  ...button
}: ButtonHTMLAttributes<HTMLButtonElement> & { readonly children: ReactNode }) {
  return (
    <button
      type="button"
      className="ui-row ui-row--plain ui-row--button ui-row--action"
      {...button}
    >
      <span className="ui-row-title">{children}</span>
    </button>
  );
}

/**
 * The destructive row, in its own group at the bottom of a page. The first tap asks in place ("Delete <name>? This
 * can't be undone.", with Cancel and Delete); only the second deletes. A refusal shows under it and keeps it asking.
 */
export function DeleteRow({
  label,
  name,
  verb = "Delete",
  note = "This can't be undone.",
  disabled,
  onDelete,
}: {
  /** "Delete secret", "Delete provider". */
  readonly label: string;
  readonly name: string;
  /** What the confirming pill says: Delete, or Disconnect. */
  readonly verb?: string;
  readonly note?: string;
  readonly disabled?: boolean;
  /** Resolves once deleted; a thrown error is shown and the row keeps asking. */
  readonly onDelete: () => Promise<void>;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const confirm = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onDelete();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="ui-group ui-group--danger" role="group" aria-label={label}>
        {asking ? (
          <div className="ui-row ui-row--confirm" role="alertdialog" aria-label={`${label}?`}>
            <RowIcon d={ICONS.trash} />
            <span className="ui-row-title">
              {verb} {name}? {note}
            </span>
            <span className="ui-row-pills">
              <Pill
                disabled={busy}
                onClick={() => {
                  setAsking(false);
                  setError(undefined);
                }}
              >
                Cancel
              </Pill>
              <Pill tone="danger" disabled={busy || disabled} onClick={() => void confirm()}>
                {busy ? `${verb}…` : verb}
              </Pill>
            </span>
          </div>
        ) : (
          <button
            type="button"
            className="ui-row ui-row--button ui-row--danger"
            disabled={disabled}
            onClick={() => setAsking(true)}
          >
            <RowIcon d={ICONS.trash} />
            <span className="ui-row-title">{label}</span>
          </button>
        )}
      </div>
      {error === undefined ? null : (
        <Footnote tone="danger" role="alert">
          {error}
        </Footnote>
      )}
    </>
  );
}

/** A pill button: `--sel` by default, `--accent-fill` when primary, red text when it deletes. */
export function Pill({
  primary = false,
  tone,
  icon: iconPath,
  children,
  className,
  ...button
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  readonly primary?: boolean;
  readonly tone?: "danger";
  /** Drawn instead of the text on a phone's page bar (✓, Refresh). */
  readonly icon?: string;
  readonly children: ReactNode;
}) {
  const classes = [
    "ui-pill",
    primary ? "ui-pill--primary" : "",
    tone === "danger" ? "ui-pill--danger" : "",
    iconPath === undefined ? "" : "ui-pill--has-icon",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button type="button" className={classes} {...button}>
      {iconPath === undefined ? null : (
        <svg {...icon} strokeWidth={2} className="ui-pill-icon">
          <path d={iconPath} />
        </svg>
      )}
      <span className="ui-pill-text">{children}</span>
    </button>
  );
}

/** Paths for the page bar's round buttons on a phone. */
export const PILL_ICONS = {
  save: "M5 12l5 5 9-10",
  refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6",
} as const;

/** A segmented control: the desktop theme switch and the Diagnostics filter only. */
export function Segmented<T extends string>({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly options: readonly { readonly id: T; readonly label: string }[];
  readonly value: T;
  readonly disabled?: boolean;
  readonly onChange: (value: T) => void;
}) {
  return (
    <div className="ui-segmented" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          role="radio"
          aria-checked={option.id === value}
          disabled={disabled}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** A usage meter: `6px` high, blue, amber from 80%. */
export function Meter({ label, percent }: { readonly label: string; readonly percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <div
      className="ui-meter"
      role="meter"
      aria-label={label}
      aria-valuenow={Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <span
        className={clamped >= 80 ? "ui-meter-fill ui-meter-fill--high" : "ui-meter-fill"}
        style={{ inlineSize: `${clamped}%` }}
      />
    </div>
  );
}
