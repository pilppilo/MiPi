/** MIPI-130 review: Settings' history entries come off before what follows them goes on. */
import { describe, expect, it } from "vitest";
import { HistoryUnwinder } from "../src/client/settings-history.ts";
import { dirtyAfter, levelKey } from "../src/client/settings-nav.tsx";
import { createElement } from "react";

/** A browser history that moves only when told its `popstate` arrived, as `history.go` is asynchronous. */
function fakeHistory() {
  const listeners: (() => void)[] = [];
  const gone: number[] = [];
  return {
    gone,
    history: {
      go: (delta: number) => gone.push(delta),
      addEventListener: (_type: "popstate", listener: () => void) => listeners.push(listener),
      removeEventListener: (_type: "popstate", listener: () => void) => {
        const at = listeners.indexOf(listener);
        if (at >= 0) listeners.splice(at, 1);
      },
    },
    /** The browser's `popstate`: every listener, in the order they were added. */
    pop: () => {
      // A copy: the unwinder removes its listener while they run.
      for (const listener of listeners.slice()) listener();
    },
    listen: (listener: () => void) => listeners.push(listener),
  };
}

describe("taking Settings' entries off", () => {
  it("runs at once when there is nothing to take off", () => {
    const browser = fakeHistory();
    const unwinder = new HistoryUnwinder(browser.history);
    const ran: string[] = [];
    unwinder.back(0, () => ran.push("then"));
    unwinder.after(() => ran.push("after"));
    expect(ran).toEqual(["then", "after"]);
    expect(browser.gone).toEqual([]);
    expect(unwinder.unwinding).toBe(false);
  });

  it("holds what follows until the entries are gone: a push made sooner would be the one taken", () => {
    const browser = fakeHistory();
    const unwinder = new HistoryUnwinder(browser.history);
    const ran: string[] = [];
    unwinder.back(2, () => ran.push("section entry"));
    unwinder.after(() => ran.push("row entry"));
    expect(browser.gone).toEqual([-2]);
    expect(unwinder.unwinding).toBe(true);
    expect(ran).toEqual([]);
    browser.pop();
    expect(ran).toEqual(["section entry", "row entry"]);
    expect(unwinder.unwinding).toBe(false);
  });

  it("lets the other popstate listeners see it isn't a Back the owner pressed", () => {
    const browser = fakeHistory();
    const unwinder = new HistoryUnwinder(browser.history);
    const seen: boolean[] = [];
    // The chat screen's listener, added when it mounted: before the unwinder's own.
    browser.listen(() => seen.push(unwinder.unwinding));
    unwinder.back(1);
    browser.pop();
    expect(seen).toEqual([true]);
    // A later Back is the owner's.
    browser.pop();
    expect(seen).toEqual([true, false]);
  });

  it("waits for an unwind under way, and only then works out how far to go", () => {
    const browser = fakeHistory();
    const unwinder = new HistoryUnwinder(browser.history);
    let depth = 3;
    const ran: string[] = [];
    unwinder.back(2, () => {
      depth = 1;
      ran.push("picked");
    });
    unwinder.back(
      () => depth + 1,
      () => ran.push("left Settings"),
    );
    expect(browser.gone).toEqual([-2]);
    browser.pop();
    expect(ran).toEqual(["picked"]);
    expect(browser.gone).toEqual([-2, -2]);
    browser.pop();
    expect(ran).toEqual(["picked", "left Settings"]);
  });

  it("keeps the rest waiting when one of them starts another unwind", () => {
    const browser = fakeHistory();
    const unwinder = new HistoryUnwinder(browser.history);
    const ran: string[] = [];
    unwinder.back(1, () => unwinder.back(1, () => ran.push("second")));
    unwinder.after(() => ran.push("push"));
    browser.pop();
    expect(ran).toEqual([]);
    browser.pop();
    expect(ran).toEqual(["second", "push"]);
  });
});

describe("pages that slide away", () => {
  it("clears only the changes of the page that reports", () => {
    const leaving = Symbol("leaving");
    const opened = Symbol("opened");
    // The new page has changes; the old one, unmounting after its slide, reports none.
    expect(dirtyAfter(opened, leaving, false)).toBe(opened);
    expect(dirtyAfter(leaving, leaving, false)).toBeUndefined();
    expect(dirtyAfter(undefined, opened, true)).toBe(opened);
  });

  it("keys a level by the key it was opened with, so a page opened again is a new one", () => {
    expect(levelKey(createElement("div", { key: 7 }), 1)).toBe("key:7");
    expect(levelKey(createElement("div", { key: 8 }), 1)).toBe("key:8");
    expect(levelKey(createElement("div"), 1)).toBe("at:1");
  });
});
