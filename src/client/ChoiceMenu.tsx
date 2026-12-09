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
import "./choice-menu.css";

export interface ChoiceMenuProps {
  readonly id?: string;
  readonly className?: string;
  readonly variant?: "row" | "compact" | "field";
  readonly "aria-label"?: string;
  readonly "aria-invalid"?: boolean;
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
}: ChoiceMenuProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef({ query: "", time: 0 });
  const listId = useId();
  const optionId = (index: number) => `${listId}-option-${index}`;
  const [localValue, setLocalValue] = useState(defaultValue);
  const [shown, setShown] = useState(false);
  const [active, setActive] = useState(-1);
  const [position, setPosition] = useState<ReturnType<typeof menuPosition>>();
  const all = [...options, ...groups.flatMap((group) => group.options)];
  const currentValue = value ?? localValue ?? all[0]?.value ?? "";
  const selected = all.find((option) => option.value === currentValue);
  const open = shown && !disabled && typeof document !== "undefined";
  const available = all.some((option) => !option.disabled);

  function dismiss(restoreFocus: boolean) {
    setShown(false);
    if (restoreFocus) trigger.current?.focus();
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
  }, [open]);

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
    const scroll = (event: Event) => {
      if (event.target !== popup.current) dismiss(true);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    };
    closeOpenMenu = close;
    window.addEventListener("keydown", escape, true);
    window.addEventListener("resize", scroll);
    window.addEventListener("scroll", scroll, true);
    return () => {
      if (closeOpenMenu === close) closeOpenMenu = undefined;
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", scroll);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [open, disabled]);

  useEffect(() => {
    const form = trigger.current?.form;
    if (!form || value !== undefined) return;
    const reset = (event: Event) => {
      queueMicrotask(() => {
        if (!event.defaultPrevented) {
          const input = field.current;
          if (input)
            input.value = defaultValue ?? options[0]?.value ?? groups[0]?.options[0]?.value ?? "";
          setLocalValue(defaultValue);
          dismiss(false);
        }
      });
    };
    form.addEventListener("reset", reset);
    return () => form.removeEventListener("reset", reset);
  }, [defaultValue, groups, options, value]);

  function onListKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Tab") {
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
        aria-label={label ?? title}
        aria-description={label === undefined && title === undefined ? undefined : selected?.label}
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
        <span className="choice-value">{selected?.label ?? currentValue}</span>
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
            <div className="choice-layer" data-choice-menu="true">
              <div className="choice-backdrop" onClick={() => dismiss(true)} />
              <div
                ref={popup}
                id={listId}
                role="listbox"
                tabIndex={-1}
                aria-label={label ?? title}
                aria-labelledby={label === undefined && title === undefined ? id : undefined}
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
