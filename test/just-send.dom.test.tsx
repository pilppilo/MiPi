/** Just Send in the chat (MIPI-157): waiting messages in place, Seen, and what the agent is doing. */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_LAYOUT } from "../src/client/marks.tsx";
import { isOwnerEntry, seenEntry } from "../src/client/session/seen.ts";
import type { SendingMessage } from "../src/client/session/sending.ts";
import type { ConversationSnapshot, TranscriptEntry } from "../src/client/session/session-state.ts";
import { Transcript } from "../src/client/Transcript.tsx";
import { messageOrigin } from "../src/lib/message-origin.ts";
import type { PiSession } from "../src/client/usePiSession.ts";
import { type AssistantMessage, PAUSE_CALL, type QueuedInput } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

let phone = false;
beforeEach(() => {
  phone = false;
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

const entry = (
  id: number,
  role: TranscriptEntry["role"],
  text: string,
  more: Partial<TranscriptEntry> = {},
): TranscriptEntry => ({ id, conversationId: 1, kind: "x", role, text, canFork: false, ...more });
/** As `transcriptEntry` reads a message with this stamp. */
const from = (speaker: string) => {
  const origin = messageOrigin({ speaker, text: "hi" });
  return {
    stamp: { speaker, time: "Wed, Dec 23, 2026, 12:00 CST" },
    ...(origin === undefined ? {} : { origin }),
  };
};
const waiting = (submissionId: number, text: string, more: Partial<QueuedInput> = {}) =>
  ({ submissionId, mode: "steer", text, withdrawable: true, ...more }) satisfies QueuedInput;
const picture = { mimeType: "image/png", data: "AA==" };
const photo: SendingMessage = {
  id: "photo",
  conversationId: 1,
  text: "look",
  images: [picture],
  state: "accepted",
  submissionId: 7,
  afterEntry: 1,
  queuedBefore: [],
};
const session = (
  given: Partial<ConversationSnapshot>,
  sending: readonly SendingMessage[] = [],
  more: Partial<PiSession> = {},
): PiSession =>
  ({
    activeConversationId: 1,
    conversations: [],
    drafts: new Map(),
    sending,
    setDraft: vi.fn(),
    activeConversation: {
      id: 1,
      entries: [entry(1, "user", "Tell me about rice")],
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
  }) as unknown as PiSession;
const chat = (...given: Parameters<typeof session>) => (
  <Transcript session={session(...given)} showSystem={false} readOnly={false} />
);
/** What stands in the chat, from the top. */
const order = (host: HTMLElement): (string | null)[] =>
  [...host.querySelectorAll(".transcript-message p, .message-seen, .thinking")].map(
    ({ textContent }) => textContent,
  );
const doing = (host: HTMLElement) => host.querySelector(".thinking")?.textContent;

describe("waiting messages in the chat", () => {
  it("stand below the reply they interrupt, before and after it is cut", () => {
    const ui = mount(
      chat({ live: { active: true, text: "Rice is" }, queued: [waiting(7, "wheat")] }),
    );
    expect(order(ui.host)).toEqual(["Tell me about rice", "Seen", "Rice is", "wheat"]);
    ui.rerender(
      chat({
        live: { active: true, text: "" },
        entries: [
          entry(1, "user", "Tell me about rice"),
          entry(2, "assistant", "Rice is"),
          entry(3, "user", "wheat"),
        ],
      }),
    );
    expect(order(ui.host)).toEqual(["Tell me about rice", "Rice is", "wheat", "Seen", "Thinking"]);
  });

  it("shows a message at once while a reply runs, and never as Seen", () => {
    const ui = mount(
      chat({ entries: [], live: { active: true, text: "Hello" } }, [
        { ...photo, images: undefined, text: "wait" },
      ]),
    );
    expect(order(ui.host)).toEqual(["Hello", "wait"]);
  });

  it("keeps one row and its pictures as a photo joins the queue, and [Image] in another tab", () => {
    const live = { active: true, text: "Hello" };
    const queued = [waiting(7, "look", { imageCount: 1 })];
    const ui = mount(chat({ live }, [photo]));
    const row = ui.host.querySelector("[data-pending-id]")!;
    expect(row.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
    ui.rerender(chat({ live, queued }, [photo]));
    expect([...ui.host.querySelectorAll("[data-pending-id]")]).toEqual([row]);
    expect(row.textContent).not.toContain("[Image]");
    ui.rerender(chat({ live, queued }));
    expect(ui.host.querySelector("[data-pending-id]")?.textContent).toBe("Youlook [Image]");
  });

  it("says why a run ended, not Thinking, while a photo it left still waits", () => {
    const failure = { taskId: 1, kind: "Run", message: "The model request failed" };
    const queued = [waiting(7, "look", { imageCount: 1 })];
    const ui = mount(chat({ queued, failure }, [photo]));
    expect(doing(ui.host)).toBeUndefined();
    expect(ui.host.querySelector('[role="alert"]')?.textContent).toContain("request failed");
    // Held by a cap, say: nothing is about to run.
    ui.rerender(chat({ queued }, [photo]));
    expect(doing(ui.host)).toBeUndefined();
    expect(ui.host.querySelectorAll("[data-pending-id] img")).toHaveLength(1);
    // The next message is on its way: the last run's end is old news.
    ui.rerender(chat({ queued, failure }, [photo, { ...photo, id: "next", submissionId: 8 }]));
    expect(doing(ui.host)).toBe("Thinking");
    expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  });

  it("goes to the latest for a message just sent, not when a later one leaves a photo waiting", () => {
    const live = { active: true, text: "Hello" };
    const text: SendingMessage = { ...photo, id: "text", text: "and this", images: undefined };
    const ui = mount(chat({ live }, [photo]));
    const view = ui.host.querySelector<HTMLElement>(".transcript")!;
    Object.defineProperties(view, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 200 },
    });
    const settle = () => act(() => vi.advanceTimersByTime(400));
    ui.rerender(chat({ live }, [photo, text]));
    settle();
    expect(view.scrollTop).toBe(800);
    act(() => {
      view.scrollTop = 100;
      view.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const queued = [waiting(7, "look", { imageCount: 1 }), waiting(8, "and this")];
    ui.rerender(chat({ live, queued }, [photo]));
    settle();
    expect(view.scrollTop).toBe(100);
    ui.rerender(chat({ live, queued }, [photo, { ...text, id: "third", text: "more" }]));
    settle();
    expect(view.scrollTop).toBe(800);
  });

  it("shows a waiting reminder as a reminder, below the owner's, and is no empty chat", () => {
    const ui = mount(
      chat({
        entries: [],
        queued: [
          waiting(5, "Scheduled instruction due now: Water the plants", { mode: "followUp" }),
          waiting(7, "wheat"),
        ],
      }),
    );
    expect(order(ui.host)).toEqual(["wheat", "Water the plants"]);
    expect(ui.host.querySelectorAll(".transcript-message--scheduled")).toHaveLength(1);
    // One line, which opens its instructions.
    expect(ui.host.querySelectorAll("details.reminder-line")).toHaveLength(1);
    expect(ui.host.textContent).not.toContain("What should we work on?");
  });

  it.each([
    ["queued", [waiting(7, "wheat")], [], "wheat", 0],
    ["on its way, with a photo", [], [photo], "look", 1],
    [
      "that is a reminder",
      [
        waiting(
          5,
          "Scheduled instruction due now: Water the plants\n\n[Notes for this run] Be brief.",
          { mode: "followUp" },
        ),
      ],
      [],
      "Water the plants",
      0,
    ],
  ] as const)("lifts a message %s on a phone", async (_, queued, sending, text, images) => {
    phone = true;
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
    const ui = mount(chat({ entries: [], live: { active: true, text: "" }, queued }, sending));
    ui.host.id = "root";
    act(() => {
      ui.host.querySelector("[data-pending-id] .transcript-message")!.dispatchEvent(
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
    expect(layer.querySelectorAll("img")).toHaveLength(images);
    const copy = [...layer.querySelectorAll("button")].find((b) => b.textContent === "Copy")!;
    await act(async () => click(copy));
    expect(writeText).toHaveBeenCalledWith(text);
  });
});

describe("Seen", () => {
  it("is the owner's alone, by the speaker, and by the text only without one", () => {
    const bot = "<bot_message>\nDone\n</bot_message>";
    const relay = '<relay from="pidu">\nHi\n</relay>\n';
    const owner = (text: string, more?: Partial<TranscriptEntry>) =>
      isOwnerEntry(entry(1, "user", text, more));
    expect(owner("hi", from("jerome"))).toBe(true);
    expect(owner("hi")).toBe(true);
    expect(owner(bot, from("jerome"))).toBe(true);
    for (const speaker of ["bot:Scout", "PiDu", "plug sign-in", "system"])
      expect(owner("hi", from(speaker))).toBe(false);
    expect([owner(bot), owner(relay)]).toEqual([false, false]);
    expect(isOwnerEntry(entry(1, "scheduled", "hi"))).toBe(false);
  });

  it("marks the last one since the last reset", () => {
    const entries = [entry(1, "user", "a"), entry(2, "user", "b"), entry(3, "assistant", "c")];
    expect(seenEntry(entries)).toBe(2);
    expect(seenEntry([...entries, entry(4, "user", "d", from("bot:Scout"))])).toBe(2);
    expect(seenEntry([...entries, entry(4, "reset", "Context reset")])).toBeUndefined();
  });

  it("stands beside the message, in the full chat too", () => {
    for (const showSystem of [false, true]) {
      const ui = mount(
        <Transcript session={session({})} showSystem={showSystem} readOnly={false} />,
      );
      const seen = ui.host.querySelectorAll(".message-seen");
      expect(seen).toHaveLength(1);
      expect(seen[0]!.closest("article")).toBeNull();
      expect(seen[0]!.previousElementSibling?.className).toContain("transcript-message--user");
      ui.unmount();
    }
  });
});

describe("what the agent is doing", () => {
  const live = { active: true, text: "" };
  const calls = [{ callId: "c", name: "web_fetch", args: {} }];
  const running = {
    live,
    entries: [entry(1, "user", "Look it up"), entry(2, "assistant", "", { toolCalls: calls })],
    tools: [{ callId: "c", name: "web_fetch", status: "running" as const }],
  };
  const writing = (...names: string[]) =>
    ({
      role: "assistant",
      content: names.map((name, index) => ({
        type: "toolCall",
        id: name === PAUSE_CALL ? `${PAUSE_CALL}_1` : `call-${index}`,
        name,
        arguments: {},
      })),
    }) as unknown as AssistantMessage;

  it("names a running tool once: in its own line, or below the messages waiting under it", () => {
    const ui = mount(chat(running));
    expect(ui.host.querySelector(".tool-fold summary")?.textContent).toBe("Web pages");
    expect(doing(ui.host)).toBeUndefined();
    ui.rerender(chat({ ...running, queued: [waiting(7, "wheat")] }));
    expect(doing(ui.host)).toBe("Web pages");
  });

  it("names the tools it is about to use, never the pause, and says Thinking otherwise", () => {
    const ui = mount(chat({ live, partial: writing("web_fetch", "search_history", "web_fetch") }));
    expect(doing(ui.host)).toBe("Web pages, Past chats");
    ui.rerender(chat({ live, partial: writing(PAUSE_CALL) }));
    expect(doing(ui.host)).toBe("Thinking");
    ui.rerender(chat({}, [photo]));
    expect(doing(ui.host)).toBe("Thinking");
  });

  it("says nothing while the answer shows, a retry says why, or nothing runs", () => {
    const ui = mount(chat({ live: { active: true, text: "Rice" }, queued: [waiting(7, "wheat")] }));
    expect(doing(ui.host)).toBeUndefined();
    ui.rerender(chat({ live: { ...live, retry: { at: 1, error: "Busy" } } }));
    expect(doing(ui.host)).toBeUndefined();
    ui.rerender(chat({}));
    expect(doing(ui.host)).toBeUndefined();
  });
});
