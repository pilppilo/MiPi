import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { capChange } from "../src/client/DailyCapPage.tsx";
import { SettingsPanel, openSettingsEntry, settingsDepth } from "../src/client/SettingsPanel.tsx";
import { PHONE_LAYOUT } from "../src/client/marks.tsx";
import type { MutationResult } from "../src/client/session/session-client.ts";
import type { DailyCapsChange, UsageReadout } from "../src/protocol.ts";
import { cleanup, click, mount, type } from "./helpers/dom.tsx";

const base: UsageReadout = {
  day: "2026-12-21",
  spent: 0.5,
  cap: 1,
  capDefault: 1,
  runs: { used: 50, cap: 50, defaultCap: 50 },
  providers: [],
  models: [],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const settings = (
  options: {
    readonly usage?: UsageReadout;
    readonly phone?: boolean;
    readonly editable?: boolean;
    readonly answer?: MutationResult | Promise<MutationResult>;
  } = {},
) => {
  const { usage = base, phone = false, editable = true, answer = { ok: true } } = options;
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === PHONE_LAYOUT ? phone : query.includes("reduced-motion"),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  act(() => openSettingsEntry());
  vi.spyOn(window.history, "back").mockImplementation(() => {
    const depth = settingsDepth(window.history.state)! - 1;
    window.history.replaceState({ mipiSettings: depth }, "", window.location.href);
    window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
  });
  vi.spyOn(window.history, "go").mockImplementation((delta = 0) => {
    for (let step = delta; step < 0; step++) window.history.back();
  });
  const onClose = vi.fn();
  const onSaveCaps = vi.fn(async (_change: DailyCapsChange) => answer);
  const node = (disabled: boolean) => (
    <SettingsPanel
      conversations={[]}
      disabled={disabled}
      onOpen={vi.fn()}
      onRestore={vi.fn()}
      onClose={onClose}
      usage={{
        usage,
        loading: false,
        error: undefined,
        options: undefined,
        onRefresh: vi.fn(),
        onLeave: vi.fn(),
        ...(editable ? { onSaveCaps } : {}),
      }}
    />
  );
  const ui = mount(node(false));
  click(button("Usage"));
  return { onSaveCaps, onClose, unmount: ui.unmount, disconnect: () => ui.rerender(node(true)) };
};

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")];
const button = (name: string): HTMLButtonElement => {
  const found = buttons().find(
    (item) =>
      item.closest(".is-leaving") === null &&
      (item.getAttribute("aria-label") ?? item.textContent ?? "").startsWith(name),
  );
  if (found === undefined) throw new Error(`No button ${name}`);
  return found;
};
const has = (name: string) => buttons().some((item) => (item.textContent ?? "").startsWith(name));
const amount = () => document.querySelector<HTMLInputElement>("form input")!;
const save = async () => {
  await act(async () => {
    document
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
};
const alertText = () => document.querySelector('form [role="alert"]')?.textContent;

describe("editing the daily caps in Settings → Usage (MIPI-180)", () => {
  it.each([false, true])("raises the round cap and goes back (phone: %s)", async (phone) => {
    const { onSaveCaps } = settings({ phone });
    expect(button("Daily round cap").textContent).toContain("50 rounds · default");
    click(button("Daily round cap"));
    expect(amount().value).toBe("50");
    expect(button("Save").disabled).toBe(true);
    // Enter with nothing changed sends nothing.
    await save();
    expect(onSaveCaps).not.toHaveBeenCalled();
    type(amount(), "200");
    expect(button("Save").disabled).toBe(false);
    await save();
    expect(onSaveCaps.mock.calls).toEqual([[{ dailyRunCap: { kind: "value", value: 200 } }]]);
    expect(document.querySelector("form")).toBeNull();
  });

  it("checks the amount before sending, and shows the agent's refusal beside it", async () => {
    const { onSaveCaps } = settings({ answer: { ok: false, message: "Not now." } });
    click(button("Daily round cap"));
    for (const bad of ["", "1.5", "-1", "1e3", "2000000", "lots"]) {
      type(amount(), bad);
      await save();
      expect(alertText()).toContain("whole number from 0 to 1,000,000");
    }
    expect(onSaveCaps).not.toHaveBeenCalled();
    type(amount(), "0");
    expect(alertText()).toBeUndefined();
    await save();
    expect(onSaveCaps).toHaveBeenCalledTimes(1);
    expect(alertText()).toBe("Not now.");
    expect(amount().value).toBe("0");
  });

  it("sets dollars, no cap, or the lane's own spend cap", async () => {
    let page = settings();
    click(button("Daily spend cap"));
    expect(has("Reset to default")).toBe(false);
    type(amount(), "$2.50");
    await save();
    expect(page.onSaveCaps.mock.calls).toEqual([
      [{ dailySpendCap: { kind: "value", value: 2.5 } }],
    ]);
    cleanup();

    page = settings();
    click(button("Daily spend cap"));
    click(document.querySelector('[role="switch"]')!);
    expect(amount()).toBeNull();
    await save();
    expect(page.onSaveCaps.mock.calls).toEqual([[{ dailySpendCap: { kind: "off" } }]]);
    cleanup();

    const { cap: _cap, ...uncapped } = base;
    page = settings({ usage: { ...uncapped, capCustom: true } });
    expect(button("Daily spend cap").textContent).toContain("No cap · custom");
    click(button("Daily spend cap"));
    // Turning the cap back on starts empty: it must not save as $0, which holds everything.
    click(document.querySelector('[role="switch"]')!);
    await save();
    expect(alertText()).toContain("spend cap must be");
    await act(async () => button("Reset to default").click());
    expect(page.onSaveCaps.mock.calls).toEqual([[{ dailySpendCap: { kind: "default" } }]]);
  });

  describe("a save that ends after its page was left", () => {
    /** Saves the round cap, and leaves its page while the save is still out. */
    const leaveWhileSaving = async () => {
      const saved = Promise.withResolvers<MutationResult>();
      const page = settings({ answer: saved.promise });
      click(button("Daily round cap"));
      type(amount(), "200");
      await save();
      click(button("Back to Usage"));
      click(button("Discard"));
      expect(document.querySelector("form")).toBeNull();
      return { ...page, finish: () => act(async () => saved.resolve({ ok: true })) };
    };

    it("leaves Usage and Settings open", async () => {
      const { finish, onClose } = await leaveWhileSaving();
      await finish();
      expect(onClose).not.toHaveBeenCalled();
      expect(button("Daily round cap")).toBeDefined();
    });

    it("leaves the other cap's page open, with what was typed there", async () => {
      const { finish } = await leaveWhileSaving();
      click(button("Daily spend cap"));
      type(amount(), "3");
      await finish();
      expect(amount().value).toBe("3");
      click(button("Back to Usage"));
      expect(document.body.textContent).toContain("Discard changes?");
    });

    it("goes back nowhere once Settings itself is gone", async () => {
      const saved = Promise.withResolvers<MutationResult>();
      const { unmount } = settings({ answer: saved.promise });
      click(button("Daily round cap"));
      type(amount(), "200");
      await save();
      unmount();
      await act(async () => saved.resolve({ ok: true }));
      expect(window.history.back).not.toHaveBeenCalled();
    });
  });

  it("sends once and goes back once for two presses before the page redraws", async () => {
    const { onSaveCaps, onClose } = settings({
      usage: { ...base, runs: { ...base.runs, cap: 200, custom: true } },
    });
    click(button("Daily round cap"));
    const reset = button("Reset to default");
    await act(async () => {
      reset.click();
      reset.click();
    });
    expect(onSaveCaps).toHaveBeenCalledTimes(1);
    expect(window.history.back).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("reads amounts as the page writes them, and no others", () => {
    const value = (kind: "rounds" | "spend", typed: string) => {
      const checked = capChange(kind, { amount: typed, off: false });
      if (!checked.ok) return undefined;
      const change = checked.change.dailyRunCap ?? checked.change.dailySpendCap;
      return change?.kind === "value" ? change.value : undefined;
    };
    expect(["1,000", "1,000,000", " 200 "].map((typed) => value("rounds", typed))).toEqual([
      1_000, 1_000_000, 200,
    ]);
    expect(["$ 2.50", "$1,000.5", ".5"].map((typed) => value("spend", typed))).toEqual([
      2.5, 1_000.5, 0.5,
    ]);
    // A decimal comma isn't thousands: 1,50 must not become $150.
    for (const typed of ["1,50", "1,5", ",5", "10,00"])
      expect(value("spend", typed)).toBeUndefined();
    expect(value("rounds", "$5")).toBeUndefined();
  });

  it("has no Default group when the agent names no default", () => {
    const { capDefault: _default, ...rest } = base;
    settings({ usage: rest });
    click(button("Daily spend cap"));
    expect(document.querySelector('[aria-label="Default"]')).toBeNull();
  });

  it("asks before leaving unsaved changes, and can't save while disconnected", () => {
    const { disconnect } = settings();
    click(button("Daily round cap"));
    type(amount(), "75");
    click(button("Back to Usage"));
    expect(document.body.textContent).toContain("Discard changes?");
    disconnect();
    expect(button("Save").disabled).toBe(true);
  });

  it("only shows the caps on an agent that can't change them", () => {
    settings({ editable: false });
    expect(document.body.textContent).toContain("50 of 50 rounds");
    expect(has("Daily round cap")).toBe(false);
  });
});
