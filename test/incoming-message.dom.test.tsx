/**
 * Messages between bots in the chat (MIPI-253), those that came and those its own bot sent: names, color, order, folding,
 * Copy, a long press and a search jump.
 */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_LAYOUT } from "../src/client/marks.tsx";
import type { ConversationSnapshot, TranscriptEntry } from "../src/client/session/session-state.ts";
import { Transcript } from "../src/client/Transcript.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";
import { type MessageOrigin, sentDetails } from "../src/lib/message-origin.ts";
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

describe("a message this chat's bot sent (MIPI-253)", () => {
  type Call = {
    readonly name: string;
    readonly args?: Record<string, unknown>;
    readonly to?: { readonly name: string; readonly conversationId?: number };
    readonly isError?: boolean;
    /** Still running: no result yet. */
    readonly open?: true;
  };
  const cloudy = { name: "Old name", conversationId: 2 };
  const message = (text: string, more: Partial<Call> = {}): Call => ({
    name: "message_bot",
    args: { name: "cloudy", text },
    to: cloudy,
    ...more,
  });
  const search: Call = { name: "web_search", args: { query: "x" } };
  /** A turn with its calls, then their results. */
  const turn = (id: number, text: string, calls: readonly Call[]): TranscriptEntry[] => [
    {
      id,
      conversationId: 1,
      kind: "pi.assistant",
      role: "assistant",
      text,
      timestamp: 1,
      canFork: false,
      toolCalls: calls.map(({ name, args = {} }, index) => ({
        callId: `${id}-${index}`,
        name,
        args,
      })),
    },
    ...calls.flatMap(({ name, to, isError = false, open }, index): TranscriptEntry[] =>
      open === true
        ? []
        : [
            {
              id: id + 1 + index,
              conversationId: 1,
              kind: "pi.tool-result",
              role: "tool",
              text: "Sent work.",
              canFork: false,
              toolResult: {
                callId: `${id}-${index}`,
                name,
                isError,
                ...(to === undefined ? {} : { details: sentDetails(to) }),
              },
            },
          ],
    ),
  ];
  /** The chat from the top: what is said, each message with its names, and each line of tools. */
  const shown = (host: HTMLElement) =>
    [
      ...host.querySelectorAll(
        ".transcript-message--assistant .markdown, .message-from, .tool-fold > summary",
      ),
    ].map((element) =>
      element.matches(".message-from")
        ? `${element.querySelector(".message-names")!.textContent}: ${element.querySelector(".message-fold")!.textContent}`
        : element.matches("summary")
          ? `[${element.textContent}]`
          : element.textContent,
    );

  it("stands where its step was, after the bot's words, between the lines of other tools", () => {
    const rex = { name: "Rex", conversationId: 9 };
    const { host } = mount(
      chat({
        entries: [
          ...turn(10, "I'll ask them.", [
            search,
            message("Check **usage**"),
            message("Check the site", { to: rex }),
            search,
            search,
          ]),
          ...turn(20, "", [search]),
          ...turn(30, "", [search, message("And this")]),
          ...turn(40, "", [search]),
        ],
      }),
    );
    expect(shown(host)).toEqual([
      "I'll ask them.",
      "[Web search]",
      "MiPi to cloudy: Check usage",
      "MiPi to Rex: Check the site",
      "[Web search (3)]",
      "[Web search]",
      "MiPi to cloudy: And this",
      "[Web search]",
    ]);
    // A later turn that sent something has a row of its own; the ones after it join it.
    expect(
      [...host.querySelectorAll("[data-entry-id]")].map((row) => row.getAttribute("data-entry-id")),
    ).toEqual(["10", "30"]);
    expect(host.textContent).not.toContain("Assistant to");
  });

  it("has the sending bot's color, and leads to the other bot's chat by its name now", async () => {
    const { host } = mount(chat({ entries: turn(10, "", [message("Check **usage**")]) }));
    // Jade, MiPi's, not cloudy's.
    expect(
      host.querySelector<HTMLElement>(".message-from")!.style.getPropertyValue("--bot-bubble"),
    ).toBe("#c2e8da");
    const links = host.querySelectorAll("button.message-sender");
    expect([...links].map(({ textContent }) => textContent)).toEqual(["cloudy"]);
    click(links[0]!);
    expect(onOpen).toHaveBeenCalledWith(2);
    await act(async () => click(host.querySelector('[aria-label="Copy message"]')!));
    expect(writeText).toHaveBeenCalledWith("Check **usage**");
  });

  it("stays a step unless the result says that it was sent", () => {
    const { host } = mount(
      chat({
        entries: [
          ...turn(10, "", [
            message("Refused", { to: undefined }),
            message("Failed", { isError: true }),
            message("Odd", { to: { name: " " } }),
          ]),
          ...turn(20, "Now", [message("On its way", { open: true })]),
        ],
        live: { active: true, text: "" },
      }),
    );
    expect(host.querySelector(".message-from")).toBeNull();
    expect(host.querySelectorAll(".tool-fold")).toHaveLength(2);
    cleanup();
    // Only its result is loaded, as after a gap: there are no words to show.
    const { host: gap } = mount(chat({ entries: turn(10, "", [message("Unseen")]).slice(1) }));
    expect(gap.querySelector(".message-from")).toBeNull();
    expect(gap.querySelectorAll(".tool-fold")).toHaveLength(1);
  });

  it("shows a new cobot's first task under the step that made it", () => {
    const made: Call = {
      name: "create_cobot",
      args: { name: "Digger", purpose: "Dig", profile: "empty", task: "Dig here" },
      to: { name: "Digger", conversationId: 3 },
    };
    const { host } = mount(chat({ entries: turn(10, "", [made]) }));
    expect(shown(host)).toEqual(["[Make cobots]", "MiPi to Digger: Dig here"]);
  });

  it("lifts the one pressed on a phone", async () => {
    phone = true;
    const { host } = mount(
      chat({ entries: turn(10, "Asking.", [message("First"), message("Second")]) }),
    );
    host.id = "root";
    act(() => {
      host.querySelectorAll(".transcript-message--from")[1]!.dispatchEvent(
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
    expect(layer.querySelector(".transcript-message--from")?.textContent).toBe("Second");
    expect(layer.querySelector(".held-message-menu--end")).toBeNull();
    const button = [...layer.querySelectorAll("button")].find((b) => b.textContent === "Copy")!;
    await act(async () => click(button));
    expect(writeText).toHaveBeenCalledWith("Second");
  });

  it("is whole when a search jumps to its turn, and the raw call with the system entries", () => {
    height = 600;
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const entries = turn(10, "Asking.", [message("Long")]);
    const jumped = mount(
      chat({ entries }, { jump: { status: "ready", conversationId: 1, entryId: 10 } as never }),
    );
    expect(jumped.host.querySelector(".message-fold")).not.toBeNull();
    expect(jumped.host.querySelector(".message-fold--closed")).toBeNull();
    cleanup();
    const { host } = mount(chat({ entries }, { showSystem: true }));
    expect(host.querySelector(".message-from")).toBeNull();
    expect(host.querySelector(".tool-execution")?.textContent).toContain("message_bot");
    expect(host.querySelector(".tool-execution")?.textContent).toContain("Sent work.");
  });
});
