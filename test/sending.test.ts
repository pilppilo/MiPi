import { describe, expect, it } from "vitest";
import {
  pendingRows,
  type SendingMessage,
  sendingMessage,
  stillSending,
} from "../src/client/session/sending.ts";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";
import { messageOrigin } from "../src/lib/message-origin.ts";
import type { QueuedInput } from "../src/protocol.ts";

const chat = (
  entries: readonly [id: number, text: string][],
  queued: readonly [id: number, text: string][] = [],
  active = false,
): ConversationSnapshot => ({
  id: 1,
  entries: entries.map(([id, text]) => ({
    id,
    conversationId: 1,
    kind: "pi.user",
    role: "user",
    text,
    canFork: true,
  })),
  earlier: false,
  gaps: [],
  live: active ? { active, text: "" } : null,
  tools: [],
  compactions: [],
  queued: queued.map(([submissionId, text]) => ({
    submissionId,
    text,
    mode: "followUp",
    withdrawable: true,
  })),
  typing: [],
});
const sent = (id: string, text: string, at: ConversationSnapshot) =>
  ({ ...sendingMessage(id, 1, text, at), state: "sent" }) as const;

/** The rows below the reply: this tab's own by their id, the queue's by submission. */
const shown = (snapshot: ConversationSnapshot, sending: readonly SendingMessage[]) =>
  pendingRows(snapshot, sending).map((row) =>
    row.kind === "own" ? row.message.id : row.input.submissionId,
  );

describe("messages on their way (MIPI-129)", () => {
  it("stay when another sender says the same words, placed or queued (MIPI-253)", () => {
    const origin = messageOrigin({ speaker: "bot:Scout", text: "ok" })!;
    const empty = chat([[3, "hi"]]);
    const sending = [sent("a", "ok", empty)];
    const both = chat(
      [
        [3, "hi"],
        [4, "ok"],
      ],
      [[9, "ok"]],
      true,
    );
    const theirs: ConversationSnapshot = {
      ...both,
      entries: both.entries.map((one) => (one.id === 4 ? { ...one, origin } : one)),
      queued: both.queued.map((one) => ({ ...one, origin })),
    };
    expect(stillSending(sending, theirs)).toBe(sending);
    expect(shown(theirs, sending)).toEqual(["a", 9]);
    // The owner's own copy still takes it.
    expect(stillSending(sending, both)).toEqual([]);
  });

  const before = chat([[3, "yes"]]);

  it("go when their own entry arrives, not for the same words said earlier", () => {
    const sending = [sent("a", "yes", before)];
    expect(stillSending(sending, before)).toBe(sending);
    expect(stillSending(sending, { ...chat([[4, "yes"]]), id: 2 })).toBe(sending);
    expect(
      stillSending(
        sending,
        chat([
          [3, "yes"],
          [4, "yes"],
        ]),
      ),
    ).toEqual([]);
  });

  it("are matched one to one, so the same text sent twice stays until its second copy", () => {
    const one = chat([
      [3, "yes"],
      [4, "yes"],
    ]);
    const left = stillSending([sent("a", "yes", before), sent("b", "yes", before)], one);
    expect(left.map(({ id }) => id)).toEqual(["b"]);
    expect(stillSending(left, one)).toBe(left);
    expect(
      stillSending(
        left,
        chat([
          [3, "yes"],
          [4, "yes"],
          [6, "yes"],
        ]),
      ),
    ).toEqual([]);
  });

  it("move to the queue only behind a running reply", () => {
    const sending = [sent("a", "next", before)];
    const idle = chat([[3, "yes"]], [[9, "next"]]);
    expect(stillSending(sending, idle)).toBe(sending);
    // Not listed twice meanwhile.
    expect(shown(idle, sending)).toEqual(["a"]);
    const busy = chat([[3, "yes"]], [[9, "next"]], true);
    expect(stillSending(sending, busy)).toEqual([]);
    expect(shown(busy, [])).toEqual([9]);
  });
});

describe("photos and waiting messages in the chat (MIPI-157)", () => {
  const picture = { mimeType: "image/png", data: "AA==" };
  const photo = (id: string, submissionId: number, more: Partial<SendingMessage> = {}) =>
    ({
      ...sendingMessage(id, 1, "", chat([[3, "hi"]])),
      state: "accepted",
      images: [picture],
      submissionId,
      ...more,
    }) satisfies SendingMessage;
  const waiting = (submissionId: number, more: Partial<QueuedInput> = {}): QueuedInput => ({
    submissionId,
    mode: "steer",
    text: "",
    withdrawable: true,
    ...more,
  });
  const view = (
    placed: readonly (readonly [id: number, caption: string, images?: number])[],
    queued: readonly QueuedInput[] = [],
  ): ConversationSnapshot => {
    const base = chat([[3, "hi"]], [], true);
    return {
      ...base,
      queued,
      entries: [
        ...base.entries,
        ...placed.map(([id, caption, images = 1]) => ({
          ...base.entries[0]!,
          id,
          text: "[Image]",
          caption,
          images: Array.from({ length: images }, (_, index) => `/images/${id}/${index}`),
        })),
      ],
    };
  };

  it("keeps a photo while it waits, and drops it in the view that places it", () => {
    const sending = [photo("p", 7)];
    const queued = view([], [waiting(7, { imageCount: 1 })]);
    expect(stillSending(sending, queued)).toBe(sending);
    expect(shown(queued, sending)).toEqual(["p"]);
    // Its entry isn't named yet: that answer comes after this view.
    expect(stillSending(sending, view([[9, ""]]))).toEqual([]);
  });

  it("takes no other photo for it: an older one, another caption or number, or a named entry's", () => {
    const sending = [photo("p", 7)];
    expect(stillSending(sending, view([]))).toBe(sending);
    expect(stillSending(sending, view([[2, ""]]))).toBe(sending);
    expect(stillSending(sending, view([[9, "other"]]))).toBe(sending);
    expect(stillSending(sending, view([[9, "", 2]]))).toBe(sending);
    const named = [photo("p", 7, { entryId: 10 })];
    expect(stillSending(named, view([[9, ""]]))).toBe(named);
    // Not accepted yet: nothing says which copy is its own.
    const sentPhoto = [photo("p", 7, { state: "sent", submissionId: undefined })];
    expect(stillSending(sentPhoto, view([[9, ""]]))).toBe(sentPhoto);
  });

  it("gives each placed photo to one message, also across views", () => {
    const first = view([[9, ""]]);
    const left = stillSending([photo("a", 7, { entryId: 9 }), photo("b", 8)], first);
    expect(left.map(({ id }) => id)).toEqual(["b"]);
    expect(stillSending(left, first)).toBe(left);
    expect(
      stillSending(
        left,
        view([
          [9, ""],
          [11, ""],
        ]),
      ),
    ).toEqual([]);
  });

  it("shows each message once, in the order it will be read", () => {
    const snapshot = view(
      [],
      [
        waiting(5, { mode: "followUp", text: "relay" }),
        waiting(7, { imageCount: 1 }),
        waiting(8, { text: "about the photo" }),
      ],
    );
    const next = sent("next", "and this", snapshot);
    expect(shown(snapshot, [photo("p", 7), next])).toEqual(["p", 8, "next", 5]);
    expect(shown({ ...snapshot, id: 2 }, [next])).toEqual([7, 8, 5]);
  });
});
