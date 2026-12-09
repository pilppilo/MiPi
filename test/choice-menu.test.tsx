import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChoiceMenu } from "../src/client/ChoiceMenu.tsx";
import { matchTypeahead, menuPosition, nextEnabledIndex } from "../src/client/choice-menu.ts";

const options = [
  { value: "apple", label: "Apple" },
  { value: "apricot", label: "Apricot", disabled: true },
  { value: "avocado", label: "Avocado" },
  { value: "banana", label: "Banana" },
];

describe("choice list navigation", () => {
  it("wraps in both directions and skips disabled options", () => {
    expect(nextEnabledIndex(options, 0, 1)).toBe(2);
    expect(nextEnabledIndex(options, 0, -1)).toBe(3);
    expect(nextEnabledIndex(options, 3, 1)).toBe(0);
    expect(nextEnabledIndex([options[1]!], -1, 1)).toBe(-1);
  });

  it("matches a prefix and cycles through repeated letters", () => {
    expect(matchTypeahead(options, "ap", 3)).toBe(0);
    expect(matchTypeahead(options, "apri", 3)).toBe(-1);
    expect(matchTypeahead(options, "AA", 0)).toBe(2);
    expect(matchTypeahead(options, "aa", 2)).toBe(0);
    // Nothing highlighted and a second letter typed: the search starts before the first option and still
    // reaches the last.
    expect(matchTypeahead(options, "ba", -2)).toBe(3);
  });
});

describe("choice list placement", () => {
  const viewport = { width: 360, height: 640 };
  it("opens below a control near the top", () => {
    const position = menuPosition({ top: 20, bottom: 64, right: 338, width: 130 }, viewport, 220);
    expect(position.placement).toBe("below");
    expect(position.style.top).toBe(68);
  });

  it("flips above the composer and clamps inside a narrow viewport", () => {
    const position = menuPosition({ top: 580, bottom: 624, right: 130, width: 110 }, viewport, 220);
    expect(position.placement).toBe("above");
    expect(position.style).toMatchObject({ left: 8, bottom: 64, maxHeight: 568 });
    const wide = menuPosition({ top: 20, bottom: 64, right: 400, width: 400 }, viewport, 220);
    expect(wide.style).toMatchObject({ left: 8, width: 344 });
  });
});

it("draws a non-submitting listbox trigger and a named value for forms", () => {
  const html = renderToStaticMarkup(
    <form>
      <ChoiceMenu name="fruit" title="Fruit" options={options} defaultValue="avocado" />
    </form>,
  );
  expect(html).toContain('type="button"');
  expect(html).toContain('aria-haspopup="listbox"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('aria-label="Fruit, Avocado"');
  expect(html).toContain('class="choice-value">Avocado');
  expect(html).toMatch(/<input type="hidden" name="fruit" value="avocado"\/>/);
});
