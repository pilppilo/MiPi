import { describe, expect, it } from "vitest";
import { resolveAvatarMood } from "../src/client/avatar-mood.ts";
import { chatDoing } from "../src/client/chat-doing.ts";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";

describe("a face's mood (MIPI-225)", () => {
  it("shows the first that applies, in order", () => {
    // Each row alone gives its mood; with every later one true as well, it still wins.
    const rows = [
      [{ approval: true }, "needs-you"],
      [{ thinking: true }, "thinking"],
      [{ activity: "running" }, "working"],
      [{ typing: true }, "listening"],
      [{ unread: true }, "done"],
      [{ paused: true }, "asleep"],
    ] as const;
    rows.forEach(([facts, mood], index) => {
      expect(resolveAvatarMood(facts)).toBe(mood);
      const later = Object.assign({}, ...rows.slice(index + 1).map(([each]) => each));
      expect(resolveAvatarMood({ ...later, ...facts })).toBe(mood);
    });
  });

  it("thinks while waiting on others, sleeps when archived, and is idle in a preview", () => {
    expect(resolveAvatarMood({ activity: "waiting" })).toBe("thinking");
    expect(resolveAvatarMood({ archived: true })).toBe("asleep");
    expect(resolveAvatarMood({})).toBe("idle");
    expect(
      resolveAvatarMood({ approval: false, activity: undefined, unread: false, paused: false }),
    ).toBe("idle");
  });
});

describe("what the open chat is doing", () => {
  const chat = (change: Partial<ConversationSnapshot>): ConversationSnapshot => ({
    id: 2,
    entries: [],
    earlier: false,
    gaps: [],
    live: null,
    tools: [],
    compactions: [],
    queued: [],
    typing: [],
    ...change,
  });
  const doing = (change: Partial<ConversationSnapshot>) => chatDoing(chat(change), [], undefined);
  const live = { active: true, text: "" } as NonNullable<ConversationSnapshot["live"]>;
  const tool = (status: string) =>
    [{ id: "t", name: "web_fetch", status }] as unknown as ConversationSnapshot["tools"];

  it("thinks only once a run has begun and until something arrives", () => {
    expect(chatDoing(undefined, [], undefined)).toBeUndefined();
    expect(doing({})).toBeUndefined();
    expect(doing({ live })).toEqual({ kind: "thinking" });
    expect(doing({ live: { ...live, text: "Hel" } })).toBeUndefined();
    expect(doing({ live, tools: tool("running") })).toBeUndefined();
    // A finished tool: the model has the floor again.
    expect(doing({ live, tools: tool("done") })).toEqual({ kind: "thinking" });
    expect(
      doing({ live: { ...live, retry: {} } as NonNullable<ConversationSnapshot["live"]> }),
    ).toBeUndefined();
  });
});
