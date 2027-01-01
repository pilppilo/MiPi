/** The message box, its model pill and the panel it opens, on a phone (MIPI-168). */
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_LAYOUT } from "../src/client/marks.tsx";
import { ModelPane, runningModel } from "../src/client/ModelSheet.tsx";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";
import { Sheet } from "../src/client/Sheet.tsx";
import type { MutationResult } from "../src/client/session/session-client.ts";
import type { PiSession } from "../src/client/usePiSession.ts";
import type { Attachment, ModelOptions, QueuedInput } from "../src/protocol.ts";
import { ChatComposer } from "./helpers/composer.tsx";
import { cleanup, click, mount, press } from "./helpers/dom.tsx";
import { modelOptionsFixture } from "./helpers/model-options.ts";

let phone = true;

beforeEach(() => {
  phone = true;
  vi.useFakeTimers();
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === PHONE_LAYOUT && phone,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Given {
  readonly conversationId?: number;
  readonly status?: PiSession["status"];
  readonly draft?: string;
  readonly pictures?: readonly Attachment[];
  readonly running?: boolean;
  readonly stopping?: boolean;
  readonly sendDraft?: PiSession["sendDraft"];
  readonly readOnly?: boolean;
  readonly capabilities?: readonly string[];
  readonly queued?: readonly QueuedInput[];
  readonly agent?: object;
  readonly options?: ModelOptions;
  readonly configure?: (id: number, change: object) => Promise<MutationResult>;
  readonly clearError?: () => void;
}
const saved = (): Promise<MutationResult> => Promise.resolve({ ok: true });

function sessionOf({
  conversationId = 1,
  status = "connected",
  draft = "",
  pictures = [],
  running = false,
  stopping = false,
  sendDraft = () => false,
  capabilities = ["run.control", "models.configure", "chat.images"],
  queued = [],
  agent,
  options = modelOptionsFixture,
  configure = saved,
  clearError = () => undefined,
}: Given = {}): PiSession {
  return {
    status,
    capabilities: new Set(capabilities),
    activeConversationId: conversationId,
    activeConversation: {
      id: conversationId,
      entries: [],
      earlier: false,
      gaps: [],
      live: running ? { active: true, text: "" } : null,
      tools: [],
      compactions: [],
      queued,
      typing: [],
      agent,
    },
    drafts: new Map([[conversationId, draft]]),
    pictures: new Map([[conversationId, pictures]]),
    sending: [],
    stopping: new Set(stopping ? [conversationId] : []),
    sendDraft,
    options,
    configureConversation: configure,
    clearError,
  } as unknown as PiSession;
}

const composer = (given: Given = {}): ReactNode => (
  <ChatComposer
    session={sessionOf(given)}
    name="Scout"
    readOnly={given.readOnly ?? false}
    promptRef={null}
  />
);

/** Mounts into the app's own root, which a sheet makes inert. */
function open(given: Given = {}): ReturnType<typeof mount> {
  const ui = mount(composer(given));
  ui.host.id = "root";
  return ui;
}
const button = (name: string): HTMLButtonElement | null =>
  document.querySelector(`button[aria-label="${name}"]`);
const pill = (): HTMLButtonElement => document.querySelector(".model-pill")!;
const sheet = (): HTMLElement | null => document.querySelector('[role="dialog"]');
const radio = (name: string): HTMLButtonElement =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((row) =>
    row.textContent?.startsWith(name),
  )!;
const isOpen = (ui: { host: HTMLElement }): boolean =>
  ui.host.querySelector("form")!.classList.contains("is-open");
const passes = (ms: number): void => act(() => vi.advanceTimersByTime(ms));

describe("the message box on a phone", () => {
  it("is one line at rest and opens while it is typed in or holds something", () => {
    const ui = open();
    expect(isOpen(ui)).toBe(false);
    expect(pill().hasAttribute("inert")).toBe(true);
    const text = ui.host.querySelector("textarea")!;
    act(() => text.focus());
    expect(isOpen(ui)).toBe(true);
    act(() => text.blur());
    expect(isOpen(ui)).toBe(false);
    ui.rerender(composer({ draft: "Hi" }));
    expect(isOpen(ui)).toBe(true);
    ui.rerender(
      composer({
        queued: [{ submissionId: 7, mode: "followUp", text: "Later", withdrawable: true }],
      }),
    );
    // Sent, so it is in the chat: the box closes again (MIPI-157).
    expect(isOpen(ui)).toBe(false);
    expect(ui.host.textContent).not.toContain("Later");
  });

  it("shows Send only with something to send, Stop while a reply runs, and both when both apply", () => {
    const shown = () => [button("Send") !== null, button("Stop") !== null];
    const ui = open();
    expect(shown()).toEqual([false, false]);
    ui.rerender(composer({ draft: "Hi" }));
    expect(shown()).toEqual([true, false]);
    ui.rerender(composer({ running: true }));
    expect(shown()).toEqual([false, true]);
    ui.rerender(composer({ running: true, draft: "Hi" }));
    expect(shown()).toEqual([true, true]);
    ui.rerender(composer({ running: true, capabilities: [] }));
    expect(shown()).toEqual([false, false]);
  });

  it.each([true, false])(
    "sends one way while a reply runs, and not while it stops (phone: %s)",
    (narrow) => {
      phone = narrow;
      const sendDraft = vi.fn(() => false);
      const given = {
        running: true,
        draft: "Hi",
        sendDraft,
      };
      const ui = open(given);
      expect(button("Send")?.title).toBe("Send");
      press("Enter", ui.host.querySelector("textarea"));
      expect(sendDraft).toHaveBeenLastCalledWith(1);
      ui.rerender(composer({ ...given, stopping: true }));
      expect(button("Stopping")?.disabled).toBe(true);
      expect(ui.host.querySelector('[role="status"]')?.textContent).toBe("Stopping");
      ui.rerender(composer({ ...given, running: false, stopping: true }));
      expect(button("Stopping")?.disabled).toBe(true);
      expect(button("Send")?.disabled).toBe(true);
      expect(ui.host.querySelector('[role="status"]')?.textContent).toBe("Stopping");
      sendDraft.mockClear();
      press("Enter", ui.host.querySelector("textarea"));
      expect(sendDraft).not.toHaveBeenCalled();
      ui.rerender(composer({ ...given, running: false, stopping: false }));
      expect(button("Stopping")).toBeNull();
      expect(button("Send")?.disabled).toBe(false);
      press("Enter", ui.host.querySelector("textarea"));
      expect(sendDraft).toHaveBeenLastCalledWith(1);
    },
  );

  it("keeps + pressable on a model that can't read images, and says why", () => {
    const ui = open();
    const add = button("Switch model to attach images")!;
    expect(add.disabled).toBe(false);
    click(add);
    expect(ui.host.querySelector('[role="status"]')?.textContent).toContain(
      "Switch to a model that reads images",
    );
    // The refusal goes with the model it was about.
    ui.rerender(
      composer({ agent: { model: { provider: "gateway", modelId: "big/model" } }, draft: "" }),
    );
    expect(ui.host.querySelector('[role="status"]')).toBeNull();
  });

  it("keeps the two menus and an always-present Send on a wide screen", () => {
    phone = false;
    const ui = open();
    expect(ui.host.querySelector("form")!.className).toBe("prompt-bar");
    expect(document.querySelector(".model-pill")).toBeNull();
    expect(document.querySelectorAll('button[aria-haspopup="listbox"]')).toHaveLength(2);
    expect(button("Send")).not.toBeNull();
  });

  it("keeps the old pickers for an agent that sends models without their provider", () => {
    const ui = open({
      options: {
        defaultModel: "a/b",
        models: [{ id: "a/b", name: "B" }],
      } as unknown as ModelOptions,
    });
    expect(document.querySelector(".model-pill")).toBeNull();
    // Out of the way of the one line at rest, like the pill.
    expect(ui.host.querySelector(".prompt-picker")!.hasAttribute("inert")).toBe(true);
    ui.rerender(
      composer({
        draft: "Hi",
        options: {
          defaultModel: "a/b",
          models: [{ id: "a/b", name: "B" }],
        } as unknown as ModelOptions,
      }),
    );
    expect(ui.host.querySelector(".prompt-picker")!.hasAttribute("inert")).toBe(false);
  });

  it("has no + without chat.images", () => {
    open({ draft: "Hi", capabilities: ["models.configure"] });
    expect(document.querySelector(".prompt-add")).toBeNull();
  });
});

describe("the model panel (MIPI-228)", () => {
  it("names the model and its effort, and leaves out an effort with no choice or no capability", () => {
    const ui = open({ draft: "Hi" });
    expect(pill().textContent).toBe("DeepSeekHigh");
    ui.rerender(
      composer({ draft: "Hi", agent: { model: { provider: "gateway", modelId: "big/model" } } }),
    );
    expect(pill().textContent).toBe("Big Model");
    ui.rerender(composer({ draft: "Hi", capabilities: [] }));
    expect(pill().textContent).toBe("DeepSeek");
  });

  it("lists models by provider, saves a pick at once and stays open", async () => {
    const configure = vi.fn(saved);
    open({ draft: "Hi", configure });
    click(pill());
    expect(sheet()!.getAttribute("aria-label")).toBe("Model and thinking");
    expect([...sheet()!.querySelectorAll("h3")].map((h) => h.textContent)).toEqual([
      "Thinking",
      "OpenCode Go",
      "Gateway",
    ]);
    expect(radio("Big Model").textContent).toBe("Big Model200K context");
    expect(radio("DeepSeek").getAttribute("aria-checked")).toBe("true");
    await act(async () => click(radio("Big Model")));
    expect(configure).toHaveBeenCalledExactlyOnceWith(1, {
      model: { provider: "gateway", modelId: "big/model" },
      thinkingLevel: "off",
    });
    expect(radio("Big Model").getAttribute("aria-checked")).toBe("true");
    expect(sheet()!.textContent).toContain("Not adjustable");
    expect(sheet()).not.toBeNull();
  });

  it("moves focus and picks a model with arrow keys across providers", async () => {
    const configure = vi.fn(saved);
    open({ draft: "Hi", configure });
    click(pill());
    const deepSeek = radio("DeepSeek");
    const big = radio("Big Model");
    expect(deepSeek.tabIndex).toBe(0);
    expect(big.tabIndex).toBe(-1);
    act(() => deepSeek.focus());
    await act(async () => press("ArrowRight"));
    expect(document.activeElement).toBe(big);
    expect(big.tabIndex).toBe(0);
    expect(deepSeek.tabIndex).toBe(-1);
    expect(configure).toHaveBeenCalledExactlyOnceWith(1, {
      model: { provider: "gateway", modelId: "big/model" },
      thinkingLevel: "off",
    });
  });

  it("offers the levels the model takes, and no others", async () => {
    const configure = vi.fn(saved);
    open({ draft: "Hi", configure });
    click(pill());
    const levels = () =>
      [...sheet()!.querySelectorAll('[aria-label="Thinking"] [role="radio"]')].map(
        (one) => `${one.textContent}${one.getAttribute("aria-checked") === "true" ? " ✓" : ""}`,
      );
    expect(levels()).toEqual(["Off", "Low", "High ✓"]);
    await act(async () => click(radio("Low")));
    expect(configure).toHaveBeenCalledExactlyOnceWith(1, { thinkingLevel: "low" });
    expect(levels()).toEqual(["Off", "Low ✓", "High"]);
    act(() => radio("Low").focus());
    await act(async () => press("ArrowLeft"));
    expect(configure).toHaveBeenLastCalledWith(1, { thinkingLevel: "off" });
    expect(document.activeElement).toBe(radio("Off"));
  });

  it("closes on a press outside, the pill, or typing, and stays open for one inside", () => {
    const ui = open({ draft: "Hi" });
    const down = (target: Element) =>
      act(() => void target.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    click(pill());
    expect(pill().getAttribute("aria-expanded")).toBe("true");
    down(radio("Big Model"));
    down(pill());
    expect(sheet()).not.toBeNull();
    click(pill());
    expect(sheet()).toBeNull();
    click(pill());
    down(document.body);
    expect(sheet()).toBeNull();
    click(pill());
    const text = ui.host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        text,
        "Hi!",
      );
      text.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(sheet()).toBeNull();
  });

  it("leaves the focus in the message box, so the keyboard stays up", () => {
    const ui = open();
    const text = ui.host.querySelector("textarea")!;
    act(() => text.focus());
    click(pill());
    expect(document.activeElement).toBe(text);
    press("Escape");
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(text);
    expect(isOpen(ui)).toBe(true);
  });

  it("isn't typing once the focus is back on the pill beside a draft", () => {
    const typing = vi.fn();
    mount(
      <ChatComposer
        session={sessionOf({ draft: "Hi" })}
        name="Scout"
        readOnly={false}
        promptRef={null}
        onTyping={typing}
      />,
    );
    act(() => pill().focus());
    click(pill());
    press("Escape");
    expect(document.activeElement).toBe(pill());
    expect(typing).not.toHaveBeenCalledWith(true);
  });

  it("says which models can't read a picture that is attached", () => {
    open({ draft: "Hi", pictures: [{ mimeType: "image/png", data: "AAAA" }] });
    click(pill());
    expect(radio("DeepSeek").textContent).toContain("Can't read images");
    expect(radio("Big Model").textContent).not.toContain("Can't read images");
  });

  it("carries a pending thinking pick into a new model before the snapshot arrives", async () => {
    const pending = Promise.withResolvers<MutationResult>();
    const configure = vi.fn(saved).mockImplementationOnce(() => pending.promise);
    const other = { ...modelOptionsFixture.models[0]!, id: "other", name: "Other Model" };
    open({
      draft: "Hi",
      configure,
      options: { ...modelOptionsFixture, models: [...modelOptionsFixture.models, other] },
    });
    click(pill());
    await act(async () => click(radio("Low")));
    expect(configure).toHaveBeenNthCalledWith(1, 1, { thinkingLevel: "low" });
    expect(radio("Low").getAttribute("aria-checked")).toBe("true");
    await act(async () => click(radio("Other Model")));
    expect(configure).toHaveBeenNthCalledWith(2, 1, {
      model: { provider: "opencode-go", modelId: "other" },
      thinkingLevel: "low",
    });
    await act(async () => pending.resolve({ ok: true }));
  });

  it("keeps an earlier effort refusal from replacing the result of a later model pick", async () => {
    const pending = Promise.withResolvers<MutationResult>();
    const configure = vi.fn(saved).mockImplementationOnce(() => pending.promise);
    const other = { ...modelOptionsFixture.models[0]!, id: "other", name: "Other Model" };
    const clearError = vi.fn();
    open({
      draft: "Hi",
      configure,
      clearError,
      options: {
        ...modelOptionsFixture,
        models: [...modelOptionsFixture.models, other],
      },
    });
    click(pill());
    await act(async () => click(radio("Low")));
    await act(async () => click(radio("Other Model")));
    await act(async () => pending.resolve({ ok: false, message: "Older effort refused" }));
    expect(sheet()!.querySelector('[role="alert"]')).toBeNull();
    expect(clearError).not.toHaveBeenCalled();
    expect(radio("Other Model").getAttribute("aria-checked")).toBe("true");
  });

  it("guards synchronous repeated model picks and recovers after a rejected promise", async () => {
    const pending = Promise.withResolvers<MutationResult>();
    const configure = vi.fn(saved).mockImplementationOnce(() => pending.promise);
    open({ draft: "Hi", configure });
    click(pill());
    act(() => {
      radio("Big Model").click();
      radio("Big Model").click();
    });
    expect(configure).toHaveBeenCalledOnce();
    await act(async () => pending.reject(new Error("Connection lost")));
    expect(sheet()!.querySelector('[role="alert"]')?.textContent).toBe("Connection lost");
    await act(async () => click(radio("Big Model")));
    expect(configure).toHaveBeenCalledTimes(2);
    expect(sheet()!.querySelector('[role="alert"]')).toBeNull();
  });

  it("picks a model without an effort, and shows no thinking, without models.configure", async () => {
    const configure = vi.fn(saved);
    open({ draft: "Hi", configure, capabilities: [] });
    click(pill());
    expect(sheet()!.querySelector('[aria-label="Thinking"]')).toBeNull();
    await act(async () => click(radio("Big Model")));
    expect(configure).toHaveBeenCalledExactlyOnceWith(1, {
      model: { provider: "gateway", modelId: "big/model" },
    });
  });

  it("keeps the effort asked for when the old model is gone", async () => {
    const configure = vi.fn(saved);
    open({
      draft: "Hi",
      configure,
      agent: { model: { provider: "gone", modelId: "old/one" }, thinkingLevel: "high" },
    });
    expect(pill().textContent).toBe("one");
    click(pill());
    expect(sheet()!.textContent).toContain("one isn't available any more");
    await act(async () => click(radio("DeepSeek")));
    expect(configure).toHaveBeenCalledExactlyOnceWith(1, {
      model: { provider: "opencode-go", modelId: "deepseek" },
      thinkingLevel: "high",
    });
  });

  it("shows no pill with no models to pick", () => {
    open({ draft: "Hi", options: { ...modelOptionsFixture, models: [] } });
    expect(document.querySelector(".model-pill, .prompt-picker")).toBeNull();
  });

  it("puts a refused pick back, says why, and doesn't leave the error behind it", async () => {
    const clearError = vi.fn();
    const ui = open({
      draft: "Hi",
      clearError,
      configure: () => Promise.resolve({ ok: false, message: "Not offered" }),
    });
    click(pill());
    await act(async () => click(radio("Big Model")));
    expect(radio("DeepSeek").getAttribute("aria-checked")).toBe("true");
    expect(sheet()!.querySelector('[role="alert"]')?.textContent).toBe("Not offered");
    expect(clearError).toHaveBeenCalledExactlyOnceWith("Not offered");
    ui.unmount();
    expect(clearError).toHaveBeenCalledOnce();
  });

  it("does not schedule a settle timer if a pick finishes after the sheet closes", async () => {
    const pending = Promise.withResolvers<MutationResult>();
    open({ draft: "Hi", configure: () => pending.promise });
    click(pill());
    click(radio("Big Model"));
    press("Escape");
    passes(300);
    expect(sheet()).toBeNull();
    const timers = vi.getTimerCount();
    await act(async () => pending.resolve({ ok: true }));
    expect(vi.getTimerCount()).toBe(timers);
  });

  it("leaves the app usable, closes on Esc without stopping the reply, and gives focus back", () => {
    const ui = open({ draft: "Hi", running: true });
    const onWindow = vi.fn();
    window.addEventListener("keydown", onWindow);
    act(() => pill().focus());
    click(pill());
    expect(ui.host.inert).toBeFalsy();
    // Opened from the keyboard: the focus is on the first choice made.
    expect(document.activeElement).toBe(radio("High"));
    expect(press("Escape")).toBe(false);
    passes(300);
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(pill());
    expect(onWindow).not.toHaveBeenCalled();
    window.removeEventListener("keydown", onWindow);
  });
});

it("gives focus back to the pill of an empty box, which stays open for it", () => {
  const ui = open();
  act(() => ui.host.querySelector("textarea")!.focus());
  act(() => pill().focus());
  click(pill());
  press("Escape");
  passes(300);
  expect(document.activeElement).toBe(pill());
  expect(pill().hasAttribute("inert")).toBe(false);
  act(() => pill().blur());
  expect(isOpen(ui)).toBe(false);
});

it("closes the empty box if the sheet's trigger becomes disabled", () => {
  const ui = open();
  act(() => ui.host.querySelector("textarea")!.focus());
  act(() => pill().focus());
  click(pill());
  ui.rerender(composer({ status: "connecting" }));
  expect(pill().disabled).toBe(true);
  press("Escape");
  passes(300);
  expect(sheet()).toBeNull();
  expect(isOpen(ui)).toBe(false);
});

it("puts the sheet away when its models disappear and does not reopen it", () => {
  const ui = open();
  act(() => ui.host.querySelector("textarea")!.focus());
  act(() => pill().focus());
  click(pill());
  ui.rerender(composer({ options: { ...modelOptionsFixture, models: [] } }));
  expect(sheet()).toBeNull();
  expect(isOpen(ui)).toBe(false);
  ui.rerender(composer());
  expect(sheet()).toBeNull();
  expect(isOpen(ui)).toBe(false);
});

it("does not mount a new sheet when the conversation changes", () => {
  const ui = open({ draft: "Hi" });
  click(pill());
  expect(sheet()).not.toBeNull();
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  ui.rerender(composer({ conversationId: 2, draft: "Still here" }));
  expect(sheet()).toBeNull();
  expect(focus.mock.contexts.some((node) => node.getAttribute("role") === "dialog")).toBe(false);
  ui.rerender(composer({ draft: "Hi" }));
  expect(sheet()).toBeNull();
});

it("says why the latest pick was refused, and nothing once one is taken", async () => {
  const answers: MutationResult[] = [
    { ok: false, message: "No model" },
    { ok: false, message: "No effort" },
    { ok: true },
  ];
  open({ draft: "Hi", configure: () => Promise.resolve(answers.shift()!) });
  click(pill());
  const why = () => sheet()!.querySelector('[role="alert"]')?.textContent;
  await act(async () => click(radio("Big Model")));
  expect(why()).toBe("No model");
  await act(async () => click(radio("Low")));
  expect(why()).toBe("No effort");
  await act(async () => click(radio("Off")));
  expect(why()).toBeUndefined();
});

describe("dragging", () => {
  /** Bot settings' Model page, where thinking is a slider. */
  const page = ({ configure = saved, readOnly = false, status = "connected", agent }: Given) => (
    <ModelPane
      running={runningModel(modelOptionsFixture, { agent } as unknown as ConversationSnapshot)!}
      configurable
      disabled={readOnly || status !== "connected"}
      onConfigure={(change) => configure(1, change)}
      onRefusalSeen={() => undefined}
    />
  );
  const slide = (): HTMLElement => document.querySelector<HTMLElement>(".thinking-slider")!;
  const touch = (target: Node, type: string, clientY: number): void => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", {
      value: type === "touchend" ? [] : [{ clientX: 50, clientY }],
    });
    act(() => void target.dispatchEvent(event));
  };
  /** Drags down by `distance` in ten moves, `ms` apart. */
  const drag = (target: Node, distance: number, ms: number): void => {
    touch(target, "touchstart", 100);
    for (let step = 1; step <= 10; step += 1) {
      passes(ms);
      touch(target, "touchmove", 100 + (distance * step) / 10);
    }
    touch(target, "touchend", 0);
  };
  let onClose: ReturnType<typeof vi.fn>;
  const openSheet = (): Node => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(500);
    onClose = vi.fn();
    mount(
      <Sheet title="Model" onClose={onClose as () => void}>
        one
      </Sheet>,
    );
    // Safari can name the text itself as what was touched.
    return sheet()!.querySelector("h2")!.firstChild!;
  };

  it("closes a sheet on a long drag or a flick, and puts a short slow one back", () => {
    const text = openSheet();
    drag(text, 100, 40);
    passes(300);
    expect(onClose).not.toHaveBeenCalled();
    expect(sheet()!.style.translate).toBe("");
    drag(text, 100, 10);
    passes(300);
    expect(onClose).toHaveBeenCalledOnce();
    cleanup();
    drag(openSheet(), 300, 40);
    passes(300);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("ignores a drag once the sheet is leaving", () => {
    const text = openSheet();
    press("Escape");
    drag(text, 60, 5);
    expect(sheet()!.style.translate).toBe("");
  });

  it("saves thinking where a drag lets go, and not for the right button or once disconnected", async () => {
    const configure = vi.fn(saved);
    const ui = mount(page({ configure }));
    const slider = slide();
    slider.setPointerCapture = () => undefined;
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 0, width: 228 } as DOMRect);
    const point = (type: string, clientX: number, button = 0, pointerId = 1) =>
      act(async () => {
        slider.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, button, pointerId }));
      });
    await point("pointerdown", 14, 2);
    await point("pointerup", 14, 2);
    expect(configure).not.toHaveBeenCalled();
    await point("pointerdown", 214);
    await point("pointerdown", 14, 0, 2);
    await point("pointerup", 14, 0, 2);
    expect(configure).not.toHaveBeenCalled();
    await point("pointermove", 114);
    expect(configure).not.toHaveBeenCalled();
    await point("pointerup", 114);
    expect(configure).toHaveBeenCalledExactlyOnceWith(1, { thinkingLevel: "low" });
    await point("pointerdown", 14);
    ui.rerender(page({ configure, readOnly: true }));
    await point("pointerup", 14);
    expect(configure).toHaveBeenCalledOnce();
  });

  it("allows a new thinking drag after capture is lost", async () => {
    const configure = vi.fn(saved);
    mount(page({ configure }));
    const slider = slide();
    slider.setPointerCapture = () => undefined;
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 0, width: 228 } as DOMRect);
    const point = (type: string, clientX: number, pointerId: number) =>
      act(async () => {
        slider.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId }));
      });
    await point("pointerdown", 14, 1);
    await point("lostpointercapture", 14, 2);
    expect(slider.querySelector("input")!.getAttribute("aria-valuetext")).toBe("Off");
    await point("lostpointercapture", 14, 1);
    expect(slider.querySelector("input")!.getAttribute("aria-valuetext")).toBe("High");
    expect(configure).not.toHaveBeenCalled();
    await point("pointerdown", 114, 2);
    await point("pointerup", 114, 2);
    expect(configure).toHaveBeenCalledExactlyOnceWith(1, { thinkingLevel: "low" });
  });

  it.each(["unadjustable model", "disabled"])(
    "allows a new thinking drag after becoming unavailable: %s",
    async (reason) => {
      const configure = vi.fn(saved);
      const ui = mount(page({ configure }));
      const point = (type: string, clientX: number, pointerId: number) => {
        const slider = slide();
        slider.setPointerCapture = () => undefined;
        vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({
          left: 0,
          width: 228,
        } as DOMRect);
        return act(async () => {
          slider.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId }));
        });
      };
      await point("pointerdown", 14, 1);
      ui.rerender(
        page({
          configure,
          ...(reason === "disabled"
            ? { status: "connecting" }
            : { agent: { model: { provider: "gateway", modelId: "big/model" } } }),
        }),
      );
      ui.rerender(page({ configure }));
      expect(slide().querySelector("input")!.getAttribute("aria-valuetext")).toBe("High");
      expect(configure).not.toHaveBeenCalled();
      await point("pointerdown", 114, 2);
      await point("pointerup", 114, 2);
      expect(configure).toHaveBeenCalledExactlyOnceWith(1, { thinkingLevel: "low" });
    },
  );
});

it("closes the topmost sheet first, and frees the app with the last", () => {
  const closed: string[] = [];
  const both = (first: boolean, second: boolean) => (
    <>
      {first ? (
        <Sheet title="First" onClose={() => closed.push("first")}>
          one
        </Sheet>
      ) : null}
      {second ? (
        <Sheet title="Second" onClose={() => closed.push("second")}>
          two
        </Sheet>
      ) : null}
    </>
  );
  const ui = mount(both(false, false));
  ui.host.id = "root";
  ui.rerender(both(true, false));
  const first = sheet()!;
  expect(ui.host.inert).toBe(true);
  ui.rerender(both(true, true));
  const layers = document.querySelectorAll<HTMLElement>(".phone-sheet-layer");
  expect(layers[0]!.inert).toBe(true);
  expect(layers[1]!.inert).toBe(false);
  press("Escape");
  passes(300);
  expect(closed).toEqual(["second"]);
  ui.rerender(both(true, false));
  expect(layers[0]!.inert).toBe(false);
  expect(document.activeElement).toBe(first);
  expect(ui.host.inert).toBe(true);
  press("Escape");
  passes(300);
  expect(closed).toEqual(["second", "first"]);
  ui.rerender(both(false, false));
  expect(ui.host.inert).toBe(false);
});
