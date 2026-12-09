/**
 * The shared choice menu in a live DOM (MIPI-138): roles, the check, keyboard and type-ahead, Esc before the page's
 * own Esc, form fields and reset, the accessible name, and closing on scroll or new choices.
 */
import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pressClosesPanel } from "../src/client/ChatHeader.tsx";
import { ChoiceMenu } from "../src/client/ChoiceMenu.tsx";
import type { ChoiceOption } from "../src/client/choice-menu.ts";
import { ChoiceRow } from "../src/client/settings-ui.tsx";
import {
  choiceTrigger,
  cleanup,
  click,
  listedChoices,
  mount,
  openList,
  optionLabel,
  pickChoice,
  press,
} from "./helpers/dom.tsx";

const fruit: readonly ChoiceOption[] = [
  { value: "apple", label: "Apple" },
  { value: "apricot", label: "Apricot", disabled: true },
  { value: "avocado", label: "Avocado" },
  { value: "banana", label: "Banana", detail: "yellow" },
  { value: "blueberry", label: "Blueberry" },
];

/** The highlighted option's label. */
const active = (): string | undefined => {
  const id = openList()?.getAttribute("aria-activedescendant");
  const option = id === null || id === undefined ? null : document.getElementById(id);
  return option === null ? undefined : optionLabel(option);
};

afterEach(cleanup);

describe("the choice menu (MIPI-138)", () => {
  it("opens a listbox of options and provider groups, with the current one checked", () => {
    mount(
      <ChoiceMenu
        aria-label="Model"
        value="b"
        options={[{ value: "auto", label: "Automatic" }]}
        groups={[
          { label: "OpenCode Go", options: [{ value: "a", label: "DeepSeek" }] },
          { label: "Gateway", options: [{ value: "b", label: "Big Model" }] },
        ]}
      />,
    );
    const trigger = choiceTrigger("Model");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    click(trigger);
    const list = openList()!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe(list.id);
    expect(list.closest("[data-choice-menu]")?.parentElement).toBe(document.body);
    expect(list.getAttribute("aria-label")).toBe("Model");
    expect(list.querySelectorAll('[role="group"]')).toHaveLength(2);
    expect(list.querySelector('[role="group"]')?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(listedChoices()).toEqual([
      "Automatic",
      "# OpenCode Go",
      "DeepSeek",
      "# Gateway",
      "✓ Big Model",
    ]);
    const checked = list.querySelector('[aria-selected="true"]')!;
    expect(checked.querySelector(".choice-check")?.textContent).toBe("✓");
    // The highlight starts on the current choice, and the list has focus.
    expect(active()).toBe("Big Model");
    expect(document.activeElement).toBe(list);
  });

  it("moves with arrows, Home and End past disabled options, and picks with Enter or Space", () => {
    const picked = vi.fn();
    mount(<ChoiceMenu aria-label="Fruit" options={fruit} onChange={picked} />);
    const trigger = choiceTrigger("Fruit");
    trigger.focus();
    // A closed trigger opens on ArrowDown.
    expect(press("ArrowDown")).toBe(false);
    expect(active()).toBe("Apple");
    press("ArrowDown");
    expect(active()).toBe("Avocado");
    press("ArrowUp");
    expect(active()).toBe("Apple");
    press("ArrowUp");
    expect(active()).toBe("Blueberry");
    press("Home");
    expect(active()).toBe("Apple");
    press("End");
    expect(active()).toBe("Blueberry");
    press("Enter");
    expect(openList()).toBeNull();
    expect(picked).toHaveBeenLastCalledWith("blueberry");
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-label")).toBe("Fruit, Blueberry");
    // A disabled option can't be clicked, and Space picks.
    click(trigger);
    click([...document.querySelectorAll('[role="option"]')][1]!);
    expect(openList()).not.toBeNull();
    press("ArrowDown");
    press(" ");
    expect(picked).toHaveBeenLastCalledWith("apple");
    expect(picked).toHaveBeenCalledTimes(2);
  });

  it("jumps by typing, and cycles through options that share a first letter", () => {
    vi.useFakeTimers();
    try {
      mount(<ChoiceMenu aria-label="Fruit" options={fruit} />);
      click(choiceTrigger("Fruit"));
      press("b");
      expect(active()).toBe("Banana");
      press("l");
      expect(active()).toBe("Blueberry");
      vi.advanceTimersByTime(700);
      // A repeated letter steps through the a's, skipping the disabled Apricot.
      press("a");
      expect(active()).toBe("Apple");
      press("a");
      expect(active()).toBe("Avocado");
      press("a");
      expect(active()).toBe("Apple");
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the first Esc itself, so the page's Esc (Settings back, switcher, Stop) needs a second", () => {
    const pageEsc = vi.fn();
    window.addEventListener("keydown", pageEsc);
    try {
      mount(<ChoiceMenu aria-label="Fruit" options={fruit} />);
      const trigger = choiceTrigger("Fruit");
      click(trigger);
      expect(press("Escape")).toBe(false);
      expect(openList()).toBeNull();
      expect(pageEsc).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger);
      press("Escape");
      expect(pageEsc).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", pageEsc);
    }
  });

  it("closes on Tab with focus back on its trigger, so Tab steps on from there", () => {
    mount(<ChoiceMenu aria-label="Fruit" options={fruit} />);
    const trigger = choiceTrigger("Fruit");
    click(trigger);
    // The browser's own Tab moves focus on from the focused element: it must be the trigger, not the gone list.
    expect(press("Tab")).toBe(true);
    expect(openList()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on an outside scroll or resize without scrolling the page back to it", () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    mount(<ChoiceMenu aria-label="Fruit" options={fruit} />);
    const trigger = choiceTrigger("Fruit");
    click(trigger);
    // Scrolling the list itself keeps it open.
    openList()!.dispatchEvent(new Event("scroll"));
    expect(openList()).not.toBeNull();
    focus.mockClear();
    act(() => {
      document.dispatchEvent(new Event("scroll"));
    });
    expect(openList()).toBeNull();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(trigger);
    click(trigger);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(openList()).toBeNull();
    focus.mockRestore();
  });

  it("closes on a tap outside, on the backdrop", () => {
    mount(<ChoiceMenu aria-label="Fruit" options={fruit} />);
    click(choiceTrigger("Fruit"));
    click(document.querySelector(".choice-backdrop")!);
    expect(openList()).toBeNull();
  });

  it("re-checks the highlight when the choices change under an open menu, and closes when none is left", () => {
    const view = mount(<ChoiceMenu aria-label="Fruit" value="banana" options={fruit} />);
    click(choiceTrigger("Fruit"));
    expect(active()).toBe("Banana");
    view.rerender(
      <ChoiceMenu
        aria-label="Fruit"
        value="banana"
        options={fruit.map((option) =>
          option.value === "banana" ? { ...option, disabled: true } : option,
        )}
      />,
    );
    expect(active()).toBe("Apple");
    view.rerender(
      <ChoiceMenu
        aria-label="Fruit"
        value="banana"
        options={fruit.map((option) => ({ ...option, disabled: true }))}
      />,
    );
    expect(openList()).toBeNull();
  });

  it("closes when a fieldset around it is disabled, as a form does while it saves", () => {
    const view = mount(
      <fieldset disabled={false}>
        <ChoiceMenu aria-label="Fruit" options={fruit} />
      </fieldset>,
    );
    const trigger = choiceTrigger("Fruit");
    // happy-dom doesn't apply a disabled fieldset to `:disabled`; browsers do.
    const matches = trigger.matches.bind(trigger);
    vi.spyOn(trigger, "matches").mockImplementation((selector) =>
      selector === ":disabled" ? view.host.querySelector("fieldset")!.disabled : matches(selector),
    );
    click(trigger);
    expect(openList()).not.toBeNull();
    view.rerender(
      <fieldset disabled>
        <ChoiceMenu aria-label="Fruit" options={fruit} />
      </fieldset>,
    );
    expect(openList()).toBeNull();
    // A disabled trigger doesn't open again.
    click(trigger);
    expect(openList()).toBeNull();
  });

  it("keeps only one menu open", () => {
    mount(
      <>
        <ChoiceMenu aria-label="First" options={fruit} />
        <ChoiceMenu aria-label="Second" options={fruit} />
      </>,
    );
    click(choiceTrigger("First"));
    click(choiceTrigger("Second"));
    expect(document.querySelectorAll('[role="listbox"]')).toHaveLength(1);
    expect(openList()?.getAttribute("aria-label")).toBe("Second");
  });
});

describe("the choice menu in a form (MIPI-138)", () => {
  it("fills a hidden field, tells the form it changed, and goes back to its default on reset", async () => {
    const changed = vi.fn();
    const input = vi.fn();
    // React's `onChange` skips hidden inputs, so the Vault forms track edits with `onInput`; a native `change`
    // listener still hears the pick.
    const view = mount(
      <form onInput={input}>
        <ChoiceMenu aria-label="Fruit" name="fruit" defaultValue="avocado" options={fruit} />
        <button type="reset">Reset</button>
      </form>,
    );
    const form = view.host.querySelector("form")!;
    form.addEventListener("change", changed);
    const trigger = choiceTrigger("Fruit");
    expect(new FormData(form).get("fruit")).toBe("avocado");
    // `type="button"`: the trigger never submits.
    expect(trigger.type).toBe("button");
    pickChoice(trigger, "Banana");
    expect(new FormData(form).get("fruit")).toBe("banana");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(input).toHaveBeenCalledTimes(1);
    expect(trigger.textContent).toContain("Banana");
    // Picking what's already chosen changes nothing.
    pickChoice(trigger, "Banana");
    expect(changed).toHaveBeenCalledTimes(1);
    form.reset();
    await vi.waitFor(() => expect(trigger.textContent).toContain("Avocado"));
    expect(new FormData(form).get("fruit")).toBe("avocado");
  });

  it("leaves a disabled choice out of the form", () => {
    const view = mount(
      <form>
        <ChoiceMenu aria-label="Fruit" name="fruit" defaultValue="apple" options={fruit} disabled />
      </form>,
    );
    expect(new FormData(view.host.querySelector("form")!).has("fruit")).toBe(false);
  });
});

describe("what a screen reader hears (MIPI-138)", () => {
  it("names the trigger by its label, then its value, as a native select", () => {
    mount(
      <>
        <ChoiceMenu aria-label="Fruit" options={fruit} defaultValue="banana" />
        <label htmlFor="thinking">Thinking</label>
        <ChoiceMenu id="thinking" options={[{ value: "low", label: "Low" }]} />
        <label>
          Toolkit
          <ChoiceMenu options={[{ value: "default", label: "Everyday" }]} />
        </label>
        <ChoiceMenu options={[{ value: "x", label: "Unlabelled" }]} />
      </>,
    );
    const names = [...document.querySelectorAll('button[aria-haspopup="listbox"]')].map((button) =>
      button.getAttribute("aria-label"),
    );
    expect(names).toEqual(["Fruit, Banana", "Thinking, Low", "Toolkit, Everyday", null]);
    // Without a label, the button's own text (its value) is its name.
    expect(document.querySelectorAll("button")[3]?.textContent).toBe("Unlabelled");
  });

  it("follows the value as it changes", () => {
    function Picker() {
      const [value, setValue] = useState("apple");
      return <ChoiceMenu aria-label="Fruit" value={value} options={fruit} onChange={setValue} />;
    }
    mount(<Picker />);
    pickChoice(choiceTrigger("Fruit"), "Avocado");
    expect(choiceTrigger("Fruit").getAttribute("aria-label")).toBe("Fruit, Avocado");
  });

  it("describes a Settings choice row by its detail line, and marks a missing choice invalid", () => {
    const view = mount(
      <ChoiceRow
        title="Login in Bitwarden"
        detail="Couldn't list the logins."
        aria-invalid
        defaultValue=""
        options={[{ value: "", label: "Choose a login", disabled: true }]}
      />,
    );
    const trigger = choiceTrigger("Login in Bitwarden", view.host);
    expect(trigger.getAttribute("aria-label")).toBe("Login in Bitwarden, Choose a login");
    expect(trigger.getAttribute("aria-invalid")).toBe("true");
    const detail = document.getElementById(trigger.getAttribute("aria-describedby")!);
    expect(detail?.textContent).toBe("Couldn't list the logins.");
    // Nothing to pick: the trigger says so, and doesn't open.
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    click(trigger);
    expect(openList()).toBeNull();
  });
});

describe("the bot panel and its menus (MIPI-138)", () => {
  it("stays open for a press inside a menu opened from it, and closes for a press elsewhere", () => {
    const details = document.createElement("details");
    details.open = true;
    const inside = details.appendChild(document.createElement("button"));
    const layer = document.body.appendChild(document.createElement("div"));
    layer.dataset.choiceMenu = "true";
    const option = layer.appendChild(document.createElement("div"));
    const elsewhere = document.body.appendChild(document.createElement("main"));
    document.body.append(details);
    expect(pressClosesPanel(details, inside)).toBe(false);
    expect(pressClosesPanel(details, option)).toBe(false);
    expect(pressClosesPanel(details, elsewhere)).toBe(true);
    details.open = false;
    expect(pressClosesPanel(details, elsewhere)).toBe(false);
  });
});
