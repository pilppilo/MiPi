/**
 * Mounting and driving web-door components in a live DOM (happy-dom, `*.dom.test.tsx`), MIPI-138: click, type, and
 * open or pick from the shared choice menu as the owner would.
 */
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

// React warns about state updates outside `act` unless it knows it runs under a test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface Mounted {
  readonly host: HTMLElement;
  readonly rerender: (node: ReactNode) => void;
  readonly unmount: () => void;
}

const mounted = new Set<Mounted>();

/** Renders into a fresh element on the page; `cleanup()` unmounts everything a test left. */
export function mount(node: ReactNode): Mounted {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(node));
  const handle: Mounted = {
    host,
    rerender: (next) => act(() => root.render(next)),
    unmount: () => {
      if (!mounted.delete(handle)) return;
      act(() => root.unmount());
      host.remove();
    },
  };
  mounted.add(handle);
  return handle;
}

export function cleanup(): void {
  for (const handle of mounted) handle.unmount();
  document.body.replaceChildren();
}

export function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

/** A key press on `element` (the focused one by default). Answers whether nothing prevented its default. */
export function press(key: string, element: Element | null = document.activeElement): boolean {
  if (element === null) throw new Error(`Nothing to press ${key} on`);
  let unprevented = true;
  act(() => {
    unprevented = element.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
  return unprevented;
}

/** Types into an input as React sees it: the native value setter, then a bubbling `input` event. */
export function type(input: HTMLInputElement, text: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** A choice menu's trigger, by its accessible name's start (its label, before the value). */
export function choiceTrigger(name: string, within: ParentNode = document): HTMLButtonElement {
  const trigger = [
    ...within.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]'),
  ].find((button) =>
    (button.getAttribute("aria-label") ?? button.textContent ?? "").startsWith(name),
  );
  if (trigger === undefined) throw new Error(`No choice named ${name}`);
  return trigger;
}

/** An option's own label, without its check or detail line. */
export const optionLabel = (option: Element): string =>
  option.querySelector("span:last-child")?.firstChild?.textContent ?? "";

export const openList = (): HTMLElement | null => document.querySelector('[role="listbox"]');

/** What an open menu offers: each group's heading, then its options, as the owner reads them. */
export function listedChoices(): string[] {
  const list = openList();
  if (list === null) throw new Error("No choice menu is open");
  return [...list.querySelectorAll('[role="option"], .choice-heading')].map((node) =>
    node.classList.contains("choice-heading")
      ? `# ${node.textContent}`
      : [
          node.getAttribute("aria-selected") === "true" ? "✓ " : "",
          optionLabel(node),
          node.querySelector("small") === null
            ? ""
            : ` · ${node.querySelector("small")?.textContent}`,
          node.getAttribute("aria-disabled") === "true" ? " (off)" : "",
        ].join(""),
  );
}

/** Opens a choice menu, reads what it offers, and closes it again. */
export function choicesOf(trigger: HTMLButtonElement): string[] {
  click(trigger);
  const listed = listedChoices();
  press("Escape");
  return listed;
}

/** Opens a choice menu and picks the option whose label is `label`. */
export function pickChoice(trigger: HTMLButtonElement, label: string): void {
  click(trigger);
  const option = [...document.querySelectorAll('[role="option"]')].find(
    (node) => optionLabel(node) === label,
  );
  if (option === undefined) throw new Error(`No option ${label}: ${listedChoices().join(", ")}`);
  click(option);
}
