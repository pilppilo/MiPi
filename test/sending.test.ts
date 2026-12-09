import { describe, expect, it } from "vitest";
import { queuedRows, sendingMessage, stillSending } from "../src/client/session/sending.ts";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";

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

describe("messages on their way (MIPI-129)", () => {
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
    expect(queuedRows(idle, sending)).toEqual([]);
    const busy = chat([[3, "yes"]], [[9, "next"]], true);
    expect(stillSending(sending, busy)).toEqual([]);
    expect(queuedRows(busy, [])).toHaveLength(1);
  });
});
