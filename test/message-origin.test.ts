/** Who sent a message, and what the owner reads of it (MIPI-253, `src/lib/message-origin.ts`). */
import { describe, expect, it } from "vitest";
import { botInput } from "../src/agent/bot-messages.ts";
import { stampInput } from "../src/agent/stamp.ts";
import { conversationSnapshot } from "../src/client/session/session-state.ts";
import { relayContent } from "../src/doors/relay/relay.ts";
import {
  messageOrigin,
  type MessageOrigin,
  sentDetails,
  sentTo,
} from "../src/lib/message-origin.ts";
import { type InboxState, queuedInputs, type TranscriptView } from "../src/protocol.ts";

const ZONE = "America/Chicago";
const AT = Date.UTC(2026, 11, 29, 18);
const from = { name: "Scout", conversationId: 7 };

/** As the chat reads a stored message, and as it reads the same one while it waits: always alike. */
function read(content: string, data?: unknown) {
  const entry = {
    id: 1,
    conversationId: 1,
    kind: "pi.user",
    model: [{ role: "user", content, timestamp: 1 }],
    ...(data === undefined ? {} : { data }),
  };
  const [placed] = conversationSnapshot(1, {
    items: [{ kind: "entry", entry }],
    docs: {},
  } as unknown as TranscriptView).entries;
  const [queued] = queuedInputs({
    items: [{ id: 1, mode: "followUp", content, entry: { kind: "pi.user", data } }],
  } as unknown as InboxState);
  const pick = (one: {
    readonly text: string;
    readonly rawText?: string;
    readonly origin?: MessageOrigin;
  }) => ({ text: one.text, rawText: one.rawText, origin: one.origin });
  expect(pick(queued!)).toEqual(pick(placed!));
  return pick(placed!);
}

describe("where a call's message went", () => {
  it("reads back what the result says, and nothing from any other shape", () => {
    for (const to of [from, { name: "Scout" }]) {
      expect(sentTo(JSON.parse(JSON.stringify(sentDetails(to))))).toEqual(to);
    }
    for (const details of [
      undefined,
      null,
      "sent",
      { service: "Plane" },
      { mipi: [] },
      { mipi: { sentTo: "Scout" } },
      { mipi: { sentTo: { name: " ", conversationId: 7 } } },
      { mipi: { sentTo: { name: "Scout", conversationId: 0 } } },
    ]) {
      expect(sentTo(details)).toBeUndefined();
    }
  });
});

describe("who sent a message", () => {
  const work = botInput("Scout", "Look **here**", ZONE, AT);

  it("is what was saved with it, with the text between the tags", () => {
    expect(read(work, { mipi: { type: "work", parts: [{ from }] } })).toEqual({
      text: "Look **here**",
      rawText: "<bot_message>\nLook **here**\n</bot_message>",
      origin: { type: "work", style: "message", parts: [{ from, text: "Look **here**" }] },
    });
  });

  it("keeps several apart, each with its own text", () => {
    const parts = [
      { from, text: "One" },
      { from: { name: "Ann" }, text: "Two" },
    ];
    const shown = read(work, { mipi: { type: "reply", parts } });
    expect(shown.origin?.parts).toEqual(parts);
    expect(shown.text).toBe("One\n\nTwo");
  });

  it.each([
    ["no data", undefined],
    ["other data", { other: 1 }],
    ["no parts", { mipi: { type: "work", parts: [] } }],
    ["no name", { mipi: { type: "work", parts: [{ from: { name: " " } }] } }],
    ["a bad id", { mipi: { type: "work", parts: [{ from: { name: "X", conversationId: "7" } }] } }],
    ["an id of 0", { mipi: { type: "work", parts: [{ from: { name: "X", conversationId: 0 } }] } }],
    [
      "a negative id",
      { mipi: { type: "work", parts: [{ from: { name: "X", conversationId: -1 } }] } },
    ],
    ["a blank type", { mipi: { type: " ", parts: [{ from }] } }],
    ["an unknown style", { mipi: { type: "work", style: "banner", parts: [{ from }] } }],
    [
      "a second part without text",
      { mipi: { type: "work", parts: [{ from, text: "a" }, { from }] } },
    ],
    ["a list", { mipi: [] }],
  ])("falls back to the stamp with %s", (_, data) => {
    expect(read(work, data).origin).toEqual({
      type: "bot",
      style: "message",
      parts: [{ from: { name: "Scout" }, text: "Look **here**" }],
    });
  });

  it("reads PiDu's older messages without the model's instructions, only when the tags fit exactly", () => {
    const whole = stampInput("PiDu", relayContent("Hello"), ZONE, AT);
    expect(read(whole)).toMatchObject({
      text: "Hello",
      origin: { parts: [{ from: { name: "PiDu" } }] },
    });
    expect(read(`${whole} And more`).text).toContain('<relay from="pidu">');
  });

  it("keeps an older plug sign-in's whole text, as a notice", () => {
    const shown = read(stampInput("plug sign-in", "Connected.\n<tools>a</tools>", ZONE, AT));
    expect(shown).toMatchObject({
      text: "Connected.\n<tools>a</tools>",
      rawText: undefined,
      origin: { style: "notice", parts: [{ from: { name: "Plug sign-in" } }] },
    });
  });

  it("is the owner for anything else, word for word", () => {
    for (const text of [
      "hi",
      work,
      "<bot_message>\nhi\n</bot_message>",
      relayContent("hi"),
      stampInput("PiDu", "hi", ZONE, AT),
    ]) {
      expect(read(stampInput("jerome", text, ZONE, AT))).toEqual({
        text,
        rawText: undefined,
        origin: undefined,
      });
    }
    // From before stamps: left as it is.
    expect(read("<bot_message>\nhi\n</bot_message>").origin).toBeUndefined();
    expect(messageOrigin({ text: "hi" })).toBeUndefined();
  });

  it("never takes a bot's message for a reminder", () => {
    const text = "Scheduled instruction due now: Water the plants";
    expect(read(botInput("Scout", text, ZONE, AT)).text).toBe(text);
    // Also with no tags before it: by its stamp, and by its saved data.
    expect(read(stampInput("plug sign-in", text, ZONE, AT))).toMatchObject({
      text,
      origin: { style: "notice" },
    });
    expect(read(text, { mipi: { type: "work", parts: [{ from }] } }).origin?.parts).toEqual([
      { from, text },
    ]);
  });
});
