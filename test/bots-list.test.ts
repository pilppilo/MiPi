import { describe, expect, it } from "vitest";
import {
  archivePrompt,
  activityByBot,
  advanceLastRead,
  archivedEntries,
  lastReadKey,
  listedBots,
  loadLastRead,
  NOTHING_READ,
  saveLastRead,
  showWaiting,
  unreadByBot,
  unreadIds,
  waitingCount,
  restoreHintFor,
} from "../src/client/session/bots-list.ts";
import type { TaskGraph } from "../src/agent/pi/shared.ts";
import type { ApprovalSummary, ConversationSummary } from "../src/protocol.ts";

const MIPI: ConversationSummary = { id: 4, kind: "main", name: "MiPi", profile: "main" };
const GROCERIES: ConversationSummary = {
  id: 9,
  kind: "bot",
  name: "Groceries",
  purpose: "Keep the list.",
};
const TRAVEL: ConversationSummary = { id: 7, kind: "bot", name: "Travel", purpose: "Plan trips." };

type State = TaskGraph["tasks"][string]["state"];
const task = (id: number, conversationId: number, state: State, owner?: number) => ({
  id,
  kind: "pi.generation",
  conversationId,
  ...(owner === undefined ? {} : { owner }),
  background: false,
  abortRequested: false,
  state,
  conversations: [],
});
const graph = (...tasks: ReturnType<typeof task>[]): TaskGraph =>
  ({ tasks: Object.fromEntries(tasks.map((node) => [String(node.id), node])) }) as never;

describe("the bots list (COD-197)", () => {
  it("lists MiPi first, then live purpose bots as made, never an archived chat or a subagent", () => {
    const listed = listedBots([
      { id: 1, archivedAt: 5, title: "Old chat" },
      GROCERIES,
      { id: 12, owner: { conversationId: 9 } },
      TRAVEL,
      { id: 13, kind: "bot", name: "Gone", archivedAt: 8 },
      { id: 14, title: "A plain chat" },
      MIPI,
    ]);
    expect(listed.main).toBe(MIPI);
    expect(listed.bots).toEqual([TRAVEL, GROCERIES]);
  });

  it("rolls each task up to its bot, ignores sleeping ones, and lets working outrank waiting", () => {
    const conversations = [MIPI, GROCERIES, TRAVEL, { id: 20, owner: { conversationId: 9 } }];
    const activity = activityByBot(
      conversations,
      graph(
        // A reminder asleep until its time: no dot.
        task(1, 4, { status: "sleeping", phase: "wait", until: 1 }),
        // Groceries waits on its subagent, whose generation runs: working.
        task(2, 9, { status: "waiting", phase: "tools", on: [3] as never, policy: "all" as never }),
        task(3, 20, { status: "running", phase: "generate" }),
        // Travel only waits.
        task(4, 7, { status: "waiting", phase: "tools", on: [] as never, policy: "all" as never }),
        // A task in a conversation the list hasn't got finds its bot through its owner task.
        task(5, 99, { status: "completing", outcome: "completed" }, 4),
      ),
    );
    expect(activity).toEqual(
      new Map([
        [9, "running"],
        [20, "running"],
        [7, "running"],
      ]),
    );
  });

  it("branches cobots under their bot, lists side chats apart, leaves helpers out, and rolls helpers up", () => {
    const cobot: ConversationSummary = { id: 14, kind: "cobot", bot: GROCERIES.id, name: "Dinner" };
    const helper: ConversationSummary = { id: 16, owner: { conversationId: cobot.id } };
    const child: ConversationSummary = { id: 17, owner: { conversationId: helper.id } };
    const chat: ConversationSummary = { id: 18, kind: "chat", name: "Notes" };
    const mipiCobot: ConversationSummary = { id: 19, kind: "cobot", bot: MIPI.id, name: "Roses" };
    const conversations = [MIPI, GROCERIES, TRAVEL, cobot, helper, child, chat, mipiCobot];
    const listed = listedBots(conversations);
    expect(listed.bots).toEqual([TRAVEL, GROCERIES]);
    // MIPI-136: a bot's cobots under it, side chats on their own, and no helper anywhere in the sidebar.
    expect(listed.cobots.get(GROCERIES.id)).toEqual([cobot]);
    expect(listed.cobots.get(MIPI.id)).toEqual([mipiCobot]);
    expect([...listed.cobots.keys()].sort()).toEqual([MIPI.id, GROCERIES.id].sort());
    expect(listed.sideChats).toEqual([chat]);
    expect(
      listedBots(conversations.map((item) => (item === chat ? { ...item, archivedAt: 3 } : item)))
        .sideChats,
    ).toEqual([]);
    const activity = activityByBot(
      conversations,
      graph(task(1, child.id, { status: "waiting", phase: "tools", on: [], policy: "allSettled" })),
    );
    expect(activity).toEqual(
      new Map([
        [child.id, "waiting"],
        [helper.id, "waiting"],
        [cobot.id, "waiting"],
        [GROCERIES.id, "waiting"],
      ]),
    );
    expect(unreadByBot(conversations, new Set([child.id]))).toEqual(new Set(activity.keys()));
    const archived = conversations.map((item) =>
      item.id === GROCERIES.id ? { ...item, archivedAt: 1 } : item,
    );
    expect(listedBots(archived).bots).toEqual([TRAVEL]);
    expect(unreadByBot(archived, new Set([child.id])).size).toBe(0);
  });

  it("guards owner loops", () => {
    const looped = [
      { id: 30, owner: { conversationId: 31 } },
      { id: 31, owner: { conversationId: 30 } },
    ];
    const activity = activityByBot(looped, graph(task(1, 30, { status: "pending", phase: "" })));
    expect([...activity.values()]).toEqual(["running"]);
    const taskLoop = graph(
      task(1, 98, { status: "running", phase: "" }, 2),
      task(2, 97, { status: "running", phase: "" }, 1),
    );
    expect(activityByBot([], taskLoop).size).toBe(2);
  });

  it("starts a new browser with nothing unread, then dots what arrives, never the open bot", () => {
    const at = (mipi: number, groceries?: number): ConversationSummary[] => [
      { ...MIPI, latestEntryId: mipi },
      { ...GROCERIES, ...(groceries === undefined ? {} : { latestEntryId: groceries }) },
    ];
    // Before the snapshot, nothing to seed.
    expect(advanceLastRead(NOTHING_READ, [], undefined)).toBe(NOTHING_READ);
    // The first snapshot: everything there is read.
    let read = advanceLastRead(NOTHING_READ, at(10, 3), 4);
    expect(read).toEqual({ seeded: true, entries: { "4": 10, "9": 3 } });
    expect(unreadIds(read, at(10, 3)).size).toBe(0);
    // New entries on both while MiPi is open: only Groceries gets a dot.
    read = advanceLastRead(read, at(12, 5), 4);
    expect(read.entries).toEqual({ "4": 12, "9": 3 });
    expect(unreadIds(read, at(12, 5))).toEqual(new Set([9]));
    // Opening Groceries reads it.
    read = advanceLastRead(read, at(12, 5), 9);
    expect(unreadIds(read, at(12, 5)).size).toBe(0);
    // Unchanged: the same object back, so nothing is written.
    expect(advanceLastRead(read, at(12, 5), 9)).toBe(read);
  });

  it("dots a bot made after the first snapshot from its first entry", () => {
    const seeded = advanceLastRead(NOTHING_READ, [{ ...MIPI, latestEntryId: 10 }], 4);
    const later = [
      { ...MIPI, latestEntryId: 10 },
      { ...GROCERIES, latestEntryId: 11 },
    ];
    expect(unreadIds(advanceLastRead(seeded, later, 4), later)).toEqual(new Set([9]));
  });

  it("keeps what was read on this device, and survives storage that holds junk", () => {
    // `Platform.storage`: it never throws (a failing browser storage is guarded in `webPlatform`).
    const items = new Map<string, string>();
    const storage = {
      get: (key: string) => items.get(key),
      set: (key: string, value: string) => void items.set(key, value),
    };
    saveLastRead(storage, "jerome", { seeded: true, entries: { "4": 10 } });
    expect(loadLastRead(storage, "jerome")).toEqual({ seeded: true, entries: { "4": 10 } });
    expect(loadLastRead(storage, "someone-else")).toEqual(NOTHING_READ);
    items.set(lastReadKey("jerome"), "{not json");
    expect(loadLastRead(storage, "jerome")).toEqual(NOTHING_READ);
    items.set(
      lastReadKey("jerome"),
      JSON.stringify({ seeded: true, entries: { "4": "x", "9": 3 } }),
    );
    expect(loadLastRead(storage, "jerome")).toEqual({ seeded: true, entries: { "9": 3 } });
  });
});

describe("what waits for the owner, on the app's icon (MIPI-133)", () => {
  const cobot: ConversationSummary = { id: 14, kind: "cobot", bot: GROCERIES.id, name: "Dinner" };
  const helper: ConversationSummary = { id: 16, owner: { conversationId: MIPI.id } };
  const conversations = [MIPI, GROCERIES, TRAVEL, cobot, helper, { id: 18, title: "Plain chat" }];
  const asks = (...ids: number[]) =>
    ids.map((conversationId) => ({ conversationId })) as unknown as ApprovalSummary[];

  it("counts each conversation once, unread or asking, and never its parent bot", () => {
    expect(waitingCount(conversations, new Set(), [])).toBe(0);
    expect(waitingCount(conversations, new Set([cobot.id]), [])).toBe(1);
    expect(waitingCount(conversations, new Set([cobot.id, 4]), asks(4, 4, 7))).toBe(3);
  });

  it("leaves out archived branches", () => {
    const archived = conversations.map((item) =>
      item.id === GROCERIES.id ? { ...item, archivedAt: 1 } : item,
    );
    expect(waitingCount(archived, new Set([9, cobot.id]), asks(cobot.id))).toBe(0);
  });

  it("counts a subagent's approval, not its unread work or a chat the sidebar doesn't list", () => {
    expect(waitingCount(conversations, new Set([helper.id, 18]), [])).toBe(0);
    expect(waitingCount(conversations, new Set([helper.id]), asks(helper.id))).toBe(1);
  });

  it("shows the count on the icon and in the title, where the host has them", () => {
    const shown: unknown[] = [];
    const platform = {
      setBadge: (count: number) => void shown.push(count),
      setTitle: (title: string) => void shown.push(title),
    };
    showWaiting(platform, 2);
    showWaiting(platform, 0);
    expect(shown).toEqual([2, "MiPi (2)", 0, "MiPi"]);
    expect(() => showWaiting({}, 2)).not.toThrow();
  });
});

describe("Settings → Archived (COD-201)", () => {
  const conversations: ConversationSummary[] = [
    MIPI,
    GROCERIES,
    { id: 1, title: "First chat", archivedAt: 10 },
    { id: 2, title: "Second chat", archivedAt: 10 },
    { id: 3, owner: { conversationId: 1 }, archivedAt: 10 },
    { id: 20, kind: "bot", name: "Garden", purpose: "Look after it.", archivedAt: 30 },
    {
      id: 21,
      kind: "cobot",
      bot: 20,
      name: "Seedlings",
      purpose: "Raise tomatoes.",
      archivedAt: 30,
    },
    { id: 22, kind: "bot", name: "Travel", purpose: "Plan trips.", archivedAt: 50 },
    { id: 23, kind: "cobot", bot: 9, name: "Dinner", archivedAt: 40 },
    { id: 24, kind: "cobot", bot: 9, name: "Lunch" },
    { id: 25, kind: "chat", name: "Notes", title: "Shopping", archivedAt: 20 },
    { id: 26, kind: "chat", name: "Ideas", archivedAt: 60 },
    { id: 27, kind: "chat", name: "Live" },
  ];

  it("lists archived bots with their cobots, then side chats, newest first, then chats from before bots", () => {
    const entries = archivedEntries(conversations);
    expect(entries.map(({ summary, kind }) => [summary.id, kind])).toEqual([
      [22, "bot"],
      [20, "bot"],
      [21, "cobot"],
      [23, "cobot"],
      [26, "chat"],
      [25, "chat"],
      [2, "earlier"],
      [1, "earlier"],
    ]);
    expect(entries.find(({ summary }) => summary.id === 20)?.detail).toBe("Look after it.");
    // A cobot shows the purpose its bot gave it (MIPI-136).
    expect(entries.find(({ summary }) => summary.id === 21)?.detail).toBe("Raise tomatoes.");
    expect(entries.find(({ summary }) => summary.id === 1)?.detail).toBe("First chat");
    // A side chat comes back on its own (MIPI-136): never waits for a bot.
    expect(entries.find(({ summary }) => summary.id === 25)?.restoreHint).toBeUndefined();
  });

  it("offers Restore for a cobot only once its bot is live", () => {
    const entries = archivedEntries(conversations);
    expect(entries.find(({ summary }) => summary.id === 21)?.restoreHint).toBe(
      "Restore Garden first.",
    );
    expect(entries.find(({ summary }) => summary.id === 23)?.restoreHint).toBeUndefined();
    expect(entries.find(({ summary }) => summary.id === 20)?.restoreHint).toBeUndefined();
    expect(
      restoreHintFor(
        conversations.find(({ id }) => id === 24),
        conversations,
      ),
    ).toBe(undefined);
    // A cobot whose bot isn't there: the agent would refuse it too.
    expect(restoreHintFor({ id: 30, kind: "cobot", bot: 99, archivedAt: 1 }, conversations)).toBe(
      "Its bot is missing.",
    );
  });

  it("asks before archiving a bot with its live cobots, or a cobot alone, and never MiPi (COD-233)", () => {
    const conversations: ConversationSummary[] = [
      { id: 4, kind: "main", name: "MiPi" },
      { id: 6, kind: "bot", name: "Garden" },
      { id: 7, kind: "cobot", bot: 6, name: "Seedlings" },
      { id: 8, kind: "cobot", bot: 6, name: "Old", archivedAt: 3 },
      { id: 9, kind: "bot", name: "Solo" },
      { id: 10, kind: "bot", name: "Gone", archivedAt: 5 },
      { id: 11, title: "Earlier" },
      { id: 12, owner: { conversationId: 6 } },
      { id: 13, kind: "chat", name: "Notes" },
    ];
    const ask = (id: number) =>
      archivePrompt(
        conversations.find((summary) => summary.id === id),
        conversations,
      );
    expect(ask(6)).toBe(
      "Archive Garden and its cobot? It stops working and keeps everything; restore it from Settings → Archived.",
    );
    expect(ask(9)).toMatch(/^Archive Solo\? /);
    expect(ask(7)).toBe(
      "Archive the cobot Seedlings? Its bot keeps working; restore it from Settings → Archived.",
    );
    // A side chat goes alone, never with a bot (MIPI-136).
    expect(ask(13)).toBe("Archive the side chat Notes? Restore it from Settings → Archived.");
    for (const id of [4, 10, 11, 12]) expect(ask(id)).toBeUndefined();
  });
});
