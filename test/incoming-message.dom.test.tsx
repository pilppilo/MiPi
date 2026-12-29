/** Messages from other senders in the chat (MIPI-253): name, color, folding, Copy, a long press and a search jump. */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_LAYOUT } from "../src/client/marks.tsx";
import type { ConversationSnapshot, TranscriptEntry } from "../src/client/session/session-state.ts";
import { Transcript } from "../src/client/Transcript.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";
import type { MessageOrigin } from "../src/lib/message-origin.ts";
import type { BotLook, ConversationSummary, QueuedInput } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

let phone = false;
/** What every message measures; a line is 24 px, so a fold cuts at 192. */
let height = 0;
const writeText = vi.fn();
const onOpen = vi.fn();
beforeEach(() => {
  phone = false;
  height = 0;
  writeText.mockReset().mockResolvedValue(undefined);
  onOpen.mockReset();
  vi.useFakeTimers();
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === PHONE_LAYOUT && phone,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: () => height,
  });
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const look = (hue: number, more: Partial<BotLook> = {}): BotLook => ({
  shape: "dip",
  hue,
  text: { kind: "initial" },
  ...more,
});
const conversations: ConversationSummary[] = [
  { id: 1, kind: "main", name: "MiPi" },
  { id: 2, kind: "bot", name: "cloudy", archivedAt: 5 },
  { id: 3, kind: "cobot", name: "Digger", bot: 2 },
];
const origin = (
  parts: MessageOrigin["parts"],
  more: Partial<MessageOrigin> = {},
): MessageOrigin => ({ type: "reply", style: "message", parts, ...more });
const theirs = (id: number, from: MessageOrigin, rawText?: string): TranscriptEntry => ({
  id,
  conversationId: 1,
  kind: "pi.user",
  role: "user",
  text: from.parts.map(({ text }) => text).join("\n\n"),
  origin: from,
  timestamp: 1,
  canFork: false,
  stamp: { speaker: "bot:Old name", time: "Tue, Dec 29, 2026, 12:00 CST" },
  ...(rawText === undefined ? {} : { rawText }),
});
const reply = origin([{ from: { name: "Old name", conversationId: 2 }, text: "Used **62%**" }]);
const two = origin([
  { from: { name: "Digger", conversationId: 3 }, text: "First" },
  { from: { name: "PiDu" }, text: "Second" },
]);
const queued = (more: Partial<QueuedInput> = {}): QueuedInput => ({
  submissionId: 9,
  mode: "followUp",
  text: "Used **62%**",
  origin: reply,
  withdrawable: false,
  ...more,
});
const chat = (
  given: Partial<ConversationSnapshot>,
  { showSystem = false, ...more }: Partial<PiSession> & { showSystem?: boolean } = {},
) => (
  <Transcript
    session={
      {
        activeConversationId: 1,
        conversations,
        marks: new Map([[2, look(201, { chatColor: "mipi" })]]),
        drafts: new Map(),
        sending: [],
        clearJump: vi.fn(),
        activeConversation: {
          id: 1,
          entries: [],
          earlier: false,
          gaps: [],
          live: null,
          tools: [],
          compactions: [],
          queued: [],
          typing: [],
          ...given,
        },
        ...more,
      } as unknown as PiSession
    }
    showSystem={showSystem}
    readOnly={false}
    onOpenConversation={onOpen}
  />
);
const names = (host: HTMLElement) =>
  [...host.querySelectorAll(".message-sender")].map(({ textContent }) => textContent);
const message = (host: HTMLElement, index = 0) =>
  host.querySelectorAll<HTMLElement>(".message-from")[index]!;

describe("a message from another sender", () => {
  it("has the sender's name now, its own color, rendered Markdown, and opens its chat", () => {
    const { host } = mount(chat({ entries: [theirs(4, reply)] }));
    expect(names(host)).toEqual(["cloudy"]);
    expect(host.textContent).not.toContain("You");
    expect(host.querySelector(".transcript-message--from strong")?.textContent).toBe("62%");
    // Sky, though cloudy's own chat takes MiPi's color.
    expect(message(host).style.getPropertyValue("--bot-bubble")).toBe("#c6e1ef");
    expect(host.querySelector(".message-seen")).toBeNull();
    click(host.querySelector("button.message-sender")!);
    expect(onOpen).toHaveBeenCalledWith(2);
  });

  it("looks the same while it waits", () => {
    const { host } = mount(chat({ queued: [queued()] }));
    expect(names(host)).toEqual(["cloudy"]);
    expect(host.querySelector("[data-pending-id] strong")?.textContent).toBe("62%");
    expect(host.textContent).not.toContain("You");
  });

  it("draws several in one row, a cobot in its bot's color and PiDu in none, and copies the one asked for", async () => {
    const { host } = mount(chat({ entries: [theirs(4, two)] }));
    expect(host.querySelectorAll("li[data-entry-id]")).toHaveLength(1);
    expect(names(host)).toEqual(["Digger", "PiDu"]);
    expect(message(host).style.getPropertyValue("--bot-bubble")).toBe("#c6e1ef");
    expect(message(host, 1).style.getPropertyValue("--bot-bubble")).toBe("");
    expect(host.querySelectorAll("button.message-sender")).toHaveLength(1);
    const copy = message(host, 1).querySelector('[aria-label="Copy message"]')!;
    await act(async () => click(copy));
    expect(writeText).toHaveBeenCalledWith("Second");
  });

  it("lifts the one pressed on a phone, in its look", async () => {
    phone = true;
    const { host } = mount(chat({ entries: [theirs(4, two)] }));
    host.id = "root";
    expect(host.querySelector('[aria-label="Copy message"]')).toBeNull();
    act(() => {
      message(host, 1)
        .querySelector(".transcript-message")!
        .dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            isPrimary: true,
          }),
        );
    });
    act(() => vi.advanceTimersByTime(380));
    const layer = document.querySelector(".held-message-layer")!;
    expect(layer.querySelector(".transcript-message--neutral")?.textContent).toBe("Second");
    const button = [...layer.querySelectorAll("button")].find((b) => b.textContent === "Copy")!;
    await act(async () => click(button));
    expect(writeText).toHaveBeenCalledWith("Second");
  });

  it("lifts what was stored with the system entries, never in the owner's bubble", async () => {
    phone = true;
    const raw = "<bot_message>\nUsed **62%**\n</bot_message>";
    const { host } = mount(
      chat(
        { entries: [theirs(4, reply, raw)], queued: [queued({ rawText: raw })] },
        { showSystem: true },
      ),
    );
    host.id = "root";
    for (const row of host.querySelectorAll("li")) {
      act(() => {
        row.querySelector(".transcript-message")!.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            isPrimary: true,
          }),
        );
      });
      act(() => vi.advanceTimersByTime(380));
      const layer = document.querySelector(".held-message-layer")!;
      expect(layer.querySelector(".transcript-message--user, .held-message-menu--end")).toBeNull();
      expect(layer.querySelector(".transcript-message--neutral")?.textContent).toBe(raw);
      const button = [...layer.querySelectorAll("button")].find((b) => b.textContent === "Copy")!;
      await act(async () => click(button));
      expect(writeText).toHaveBeenLastCalledWith(raw);
      act(() => vi.advanceTimersByTime(2_000));
      act(() => vi.advanceTimersByTime(2_000));
      expect(document.querySelector(".held-message-layer")).toBeNull();
    }
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it("folds only a long one, whole in the page either way", () => {
    const code = origin([{ from: { name: "PiDu" }, text: "```\nrun\n```\n\nThe end" }]);
    const ui = mount(chat({ entries: [theirs(4, code)] }));
    const more = () => ui.host.querySelector<HTMLButtonElement>(".message-more")!;
    expect(more().hidden).toBe(true);
    height = 600;
    ui.rerender(chat({ entries: [theirs(4, { ...code })] }));
    expect(more().hidden).toBe(false);
    expect(ui.host.querySelector(".message-fold--closed pre")?.textContent).toContain("run");
    expect(ui.host.querySelector(".message-fold--closed")?.textContent).toContain("The end");
    click(more());
    expect(ui.host.querySelector(".message-fold--closed")).toBeNull();
    expect(more().textContent).toBe("Show less");
  });

  it("is open before a search jump scrolls to it, once, and stays open", () => {
    height = 600;
    const entries = [theirs(4, two), theirs(5, reply)];
    const closedAtScroll: number[] = [];
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
      this: Element,
    ) {
      closedAtScroll.push(this.querySelectorAll(".message-fold--closed").length);
    });
    const ui = mount(
      chat({ entries }, { jump: { status: "ready", conversationId: 1, entryId: 4 } as never }),
    );
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(closedAtScroll).toEqual([0]);
    ui.rerender(chat({ entries }));
    expect(ui.host.querySelectorAll(".message-fold--closed")).toHaveLength(1);
    expect(ui.host.querySelector("[data-entry-id='4'] .message-fold--closed")).toBeNull();
  });

  it("is one muted line for a notice", () => {
    const signedIn = origin([{ from: { name: "Plug sign-in" }, text: "Cloud is connected." }], {
      style: "notice",
    });
    const { host } = mount(chat({ entries: [theirs(4, signedIn)] }));
    expect(host.querySelector(".message-from")).toBeNull();
    expect(host.querySelector(".transcript-message--notice .markdown")?.textContent).toBe(
      "Cloud is connected.",
    );
    expect(host.textContent).not.toContain("You");
  });

  it("shows everything stored with the system entries: sender, time, type and tags", () => {
    const raw = "<bot_message>\nUsed **62%**\n</bot_message>";
    const stamp = { speaker: "bot:Old name", time: "Tue, Dec 29, 2026, 12:01 CST" };
    const { host } = mount(
      chat(
        { entries: [theirs(4, reply, raw)], queued: [queued({ rawText: raw, stamp })] },
        { showSystem: true },
      ),
    );
    const rows = [...host.querySelectorAll("li")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelector("strong")?.textContent).toBe("cloudy");
      expect(row.querySelector(".message-stamp")?.textContent).toMatch(
        /^bot:Old name · Tue, Dec 29, 2026, 12:0\d CST · reply$/,
      );
      expect(row.textContent).toContain(raw);
    }
    expect(host.textContent).not.toContain("You");
  });
});
