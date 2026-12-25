import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  type ChoiceGroup,
  type ChoiceOption,
  matchTypeahead,
  menuPosition,
  nextEnabledIndex,
  repeatedKey,
} from "./choice-menu.ts";
import { useBotColors } from "./chat-colors.ts";
import "./choice-menu.css";

export interface ChoiceMenuProps {
  readonly id?: string;
  readonly className?: string;
  readonly variant?: "row" | "compact" | "field";
  readonly "aria-label"?: string;
  readonly "aria-invalid"?: boolean;
  /** Ids of text that describes the choice (a Settings row's detail line). */
  readonly "aria-describedby"?: string;
  readonly title?: string;
  readonly leading?: ReactNode;
  readonly value?: string;
  readonly defaultValue?: string;
  readonly name?: string;
  readonly disabled?: boolean;
  readonly options?: readonly ChoiceOption[];
  readonly groups?: readonly ChoiceGroup[];
  readonly onChange?: (value: string) => void;
}

let closeOpenMenu: (() => void) | undefined;

/** A `<label>`'s own words: its text without the control inside it. */
function labelWords(node: Node, control: Node): string {
  if (node === control) return "";
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  return [...node.childNodes].map((child) => labelWords(child, control)).join("");
}

export function ChoiceMenu({
  id,
  className,
  variant = "compact",
  title,
  leading,
  value,
  defaultValue,
  name,
  disabled,
  options = [],
  groups = [],
  onChange,
  "aria-label": label,
  "aria-invalid": invalid,
  "aria-describedby": describedBy,
}: ChoiceMenuProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef({ query: "", time: 0 });
  const botColors = useBotColors();
  const listId = useId();
  const optionId = (index: number) => `${listId}-option-${index}`;
  const [localValue, setLocalValue] = useState(defaultValue);
  const [shown, setShown] = useState(false);
  const [active, setActive] = useState(-1);
  const [position, setPosition] = useState<ReturnType<typeof menuPosition>>();
  const [labelText, setLabelText] = useState<string>();
  const all = [...options, ...groups.flatMap((group) => group.options)];
  const optionKey = all
    .map((option) => `${option.value}\u0000${option.disabled ? 1 : 0}`)
    .join("\u0001");
  const currentValue = value ?? localValue ?? all[0]?.value ?? "";
  const selected = all.find((option) => option.value === currentValue);
  const open = shown && !disabled && typeof document !== "undefined";
  const available = all.some((option) => !option.disabled);
  // The button's name carries its value, as a native select's does: `aria-label` (or a `<label for>`) would
  // otherwise replace the text inside the button, and screen readers would never say what is chosen.
  const spokenName = label ?? title ?? labelText;
  const shownValue = selected?.label ?? currentValue;
  const accessibleName =
    spokenName === undefined
      ? undefined
      : shownValue === ""
        ? spokenName
        : `${spokenName}, ${shownValue}`;
  // The latest reset target, read by the form's `reset` listener without re-attaching it on every render.
  const resetTo = useRef({ value: defaultValue, field: defaultValue ?? all[0]?.value ?? "" });
  resetTo.current = { value: defaultValue, field: defaultValue ?? all[0]?.value ?? "" };

  /** Closes the menu. Focus goes back to the trigger without scrolling to it: the page stays where it is. */
  function dismiss(restoreFocus: boolean) {
    setShown(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }

  function show(direction: 1 | -1 = 1) {
    const button = trigger.current;
    if (open || !button || button.matches(":disabled") || !available) return;
    closeOpenMenu?.();
    search.current = { query: "", time: 0 };
    const index = all.findIndex((option) => option.value === currentValue && !option.disabled);
    setActive(index < 0 ? nextEnabledIndex(all, direction === 1 ? -1 : 0, direction) : index);
    setPosition(undefined);
    setShown(true);
  }

  function pick(option: ChoiceOption | undefined) {
    if (!option || option.disabled) return;
    dismiss(true);
    if (option.value === currentValue) return;
    if (value === undefined) setLocalValue(option.value);
    const input = field.current;
    if (input) input.value = option.value;
    onChange?.(option.value);
    // React's onChange does not track hidden inputs. onInput still bubbles to the form.
    (input ?? trigger.current)?.dispatchEvent(new Event("input", { bubbles: true }));
    input?.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // A `<label for>` names the trigger: read its words once mounted, to put the value after them.
  useLayoutEffect(() => {
    const button = trigger.current;
    if (!button || label !== undefined || title !== undefined) return;
    const words = [...(button.labels ?? [])]
      .map((element) => labelWords(element, button))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    setLabelText(words === "" ? undefined : words);
  }, [label, title]);

  // Placed on open, and again when the choices change under an open menu (`options.updated`).
  useLayoutEffect(() => {
    const button = trigger.current;
    const list = popup.current;
    if (!open || !button || !list) return;
    const bounds = button.getBoundingClientRect();
    setPosition(
      menuPosition(
        bounds,
        { width: window.innerWidth, height: window.innerHeight },
        list.scrollHeight,
      ),
    );
  }, [open, optionKey]);

  // A disabled `<fieldset>` around the trigger (a form saving) disables it without a prop change: close then too.
  useLayoutEffect(() => {
    if (open && trigger.current?.matches(":disabled")) dismiss(false);
  });

  // New choices under an open menu: keep the highlight on an enabled one, or close if none is left.
  useEffect(() => {
    if (!open) return;
    if (!available) {
      dismiss(true);
      return;
    }
    const current = all[active];
    if (current === undefined || current.disabled) {
      const index = all.findIndex((option) => option.value === currentValue && !option.disabled);
      setActive(index < 0 ? nextEnabledIndex(all, -1, 1) : index);
    }
  }, [optionKey]);

  useLayoutEffect(() => {
    if (open && position) popup.current?.focus({ preventScroll: true });
  }, [open, position]);

  useLayoutEffect(() => {
    const list = popup.current;
    const option = document.getElementById(optionId(active));
    if (!list || !option || !position) return;
    const bounds = list.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
    if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
  }, [open, active, listId, position]);

  useEffect(() => {
    if (disabled) setShown(false);
    if (!open) return;
    const close = () => dismiss(false);
    // The page scrolled or resized under the menu: close it, and hand focus back only if the menu had it.
    const external = (event: Event) => {
      if (event.target instanceof Node && popup.current?.contains(event.target)) return;
      dismiss(popup.current?.contains(document.activeElement) ?? false);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    };
    closeOpenMenu = close;
    window.addEventListener("keydown", escape, true);
    window.addEventListener("resize", external);
    window.addEventListener("scroll", external, true);
    return () => {
      if (closeOpenMenu === close) closeOpenMenu = undefined;
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", external);
      window.removeEventListener("scroll", external, true);
    };
  }, [open, disabled]);

  const controlled = value !== undefined;
  useEffect(() => {
    const form = trigger.current?.form;
    if (!form || controlled) return;
    const reset = (event: Event) => {
      queueMicrotask(() => {
        if (!event.defaultPrevented) {
          const input = field.current;
          if (input) input.value = resetTo.current.field;
          setLocalValue(resetTo.current.value);
          dismiss(false);
        }
      });
    };
    form.addEventListener("reset", reset);
    return () => form.removeEventListener("reset", reset);
  }, [controlled]);

  function onListKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Tab") {
      // Focus is on the trigger before the browser moves it, so Tab and Shift+Tab step on from the trigger,
      // as from a native select. No preventDefault: that would keep focus on the trigger.
      dismiss(true);
      return;
    }
    const { key } = event;
    if (key === "ArrowDown" || key === "ArrowUp") {
      setActive(nextEnabledIndex(all, active, key === "ArrowDown" ? 1 : -1));
    } else if (key === "Home" || key === "End") {
      setActive(nextEnabledIndex(all, key === "Home" ? -1 : 0, key === "Home" ? 1 : -1));
    } else if (key === "Enter" || (key === " " && Date.now() - search.current.time > 600)) {
      pick(all[active]);
    } else if (key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const time = Date.now();
      const query = time - search.current.time > 600 ? key : search.current.query + key;
      search.current = { time, query };
      const index = matchTypeahead(
        all,
        query,
        active - (query.length > 1 && !repeatedKey(query) ? 1 : 0),
      );
      if (index >= 0) setActive(index);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function renderOption(option: ChoiceOption, index: number) {
    const checked = option.value === currentValue;
    return (
      <div
        key={option.value}
        id={optionId(index)}
        role="option"
        aria-selected={checked}
        aria-disabled={option.disabled || undefined}
        data-active={active === index || undefined}
        className="choice-option"
        title={option.title}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse" && !option.disabled) setActive(index);
        }}
        onClick={() => pick(option)}
      >
        <span aria-hidden="true" className="choice-check">
          {checked ? "✓" : ""}
        </span>
        <span>
          {option.label}
          {option.detail ? <small>{option.detail}</small> : null}
        </span>
      </div>
    );
  }

  let groupOffset = options.length;
  return (
    <>
      <button
        ref={trigger}
        id={id}
        type="button"
        className={`choice-trigger choice-trigger--${variant}${className ? ` ${className}` : ""}`}
        disabled={disabled}
        aria-disabled={!available || undefined}
        aria-label={accessibleName}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => (open ? dismiss(true) : show())}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          show(event.key === "ArrowDown" ? 1 : -1);
        }}
      >
        {leading}
        <span className="choice-value">{shownValue}</span>
        <svg
          viewBox="0 0 12 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          aria-hidden="true"
          className="ui-choice-mark"
        >
          <path d="M3 6l3-3 3 3M3 10l3 3 3-3" />
        </svg>
      </button>
      {name === undefined ? null : (
        <input ref={field} type="hidden" name={name} value={currentValue} disabled={disabled} />
      )}
      {open
        ? createPortal(
            <div className="choice-layer" data-choice-menu="true" {...botColors}>
              <div className="choice-backdrop" onClick={() => dismiss(true)} />
              <div
                ref={popup}
                id={listId}
                role="listbox"
                tabIndex={-1}
                aria-label={spokenName}
                aria-labelledby={spokenName === undefined ? id : undefined}
                aria-activedescendant={all[active] ? optionId(active) : undefined}
                className="choice-list"
                data-placement={position?.placement}
                style={
                  position?.style ?? {
                    visibility: "hidden",
                    width: Math.min(
                      window.innerWidth - 16,
                      Math.max(trigger.current?.offsetWidth ?? 0, 176),
                    ),
                  }
                }
                onKeyDown={onListKey}
              >
                {options.map(renderOption)}
                {groups.map((group, index) => {
                  const offset = groupOffset;
                  groupOffset += group.options.length;
                  const heading = `${listId}-group-${index}`;
                  return (
                    <div key={heading} role="group" aria-labelledby={heading}>
                      <div id={heading} className="choice-heading">
                        {group.label}
                      </div>
                      {group.options.map((option, item) => renderOption(option, offset + item))}
                    </div>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
