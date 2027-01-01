/**
 * Core's message search (MIPI-132, `src/agent/history-search.ts`): which conversations it reads, what it skips, the
 * stamps it never matches, fair round-robin scanning, and its two stop states.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  MemoryStorage,
  UserEntry,
} from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { Bots } from "../src/agent/conversations.ts";
import { searchConversations, type HistorySearchOptions } from "../src/agent/history-search.ts";
import { OWNER_ALL_SCOPE, OWNER_SCOPE } from "../src/agent/visibility.ts";

const ctx = BACKGROUND_CONTEXT;
let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close(ctx);
  harness = undefined;
});

async function open(): Promise<Harness> {
  harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    ctx,
  );
  return harness;
}

type Turn = { readonly user: string; readonly assistant?: string; readonly calls?: string };

/** A conversation with the given turns, oldest first; its id and each written entry's id. */
async function conversation(
  h: Harness,
  turns: readonly Turn[],
): Promise<{ id: number; entries: number[] }> {
  return h.commit(async (tx) => {
    const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const entries: number[] = [];
    for (const [index, turn] of turns.entries()) {
      const user = await tx.appendEntry(UserEntry, created.id, {
        model: [{ role: "user", content: turn.user, timestamp: 1_000 + index }],
      });
      entries.push(user.id);
      if (turn.assistant !== undefined || turn.calls !== undefined) {
        const content = [
          ...(turn.assistant === undefined ? [] : [{ type: "text", text: turn.assistant }]),
          ...(turn.calls === undefined
            ? []
            : [{ type: "toolCall", id: `call-${index}`, name: turn.calls, arguments: {} }]),
        ];
        const assistant = await tx.appendEntry(AssistantEntry, created.id, {
          model: [{ role: "assistant", content, timestamp: 2_000 + index } as never],
        });
        entries.push(assistant.id);
      }
    }
    return { id: created.id, entries };
  }, ctx);
}

const search = (h: Harness, term: string, options: Partial<HistorySearchOptions> = {}) =>
  searchConversations({ commit: (change, context) => h.commit(change, context) }, term, ctx, {
    scope: OWNER_SCOPE,
    maxMatches: 30,
    ...options,
  });

describe("core message search", () => {
  // A subagent's conversation is left out by visibility itself (`visibility.test.ts`, `search.test.ts`).
  it("reads archived chats only in the owner-all scope", async () => {
    const h = await open();
    const kept = await conversation(h, [{ user: "tulips in spring" }]);
    const archived = await conversation(h, [{ user: "tulips in autumn" }]);
    await h.commit(async (tx) => {
      (await tx.doc(Bots)).archived = { [String(archived.id)]: 5 };
    }, ctx);

    const owner = await search(h, "tulips");
    expect(owner.matches.map(({ conversationId }) => conversationId)).toEqual([kept.id]);
    const all = await search(h, "tulips", { scope: OWNER_ALL_SCOPE });
    expect(all.matches.map(({ conversationId }) => conversationId)).toEqual([archived.id, kept.id]);
  });

  it("skips a turn that called a skipped tool only when asked to", async () => {
    const h = await open();
    await conversation(h, [
      { user: "find postgres", assistant: "postgres it is", calls: "search_history" },
      { user: "postgres again" },
    ]);
    expect((await search(h, "postgres")).matches).toHaveLength(3);
    const skipping = await search(h, "postgres", { skipToolCalls: new Set(["search_history"]) });
    expect(skipping.matches.map(({ snippet }) => snippet)).toEqual(["postgres again"]);
  });

  it("never matches a message's time stamp, and marks the match in its snippet", async () => {
    const h = await open();
    await conversation(h, [
      { user: "[Jerome · Thu, Dec 10, 2026, 03:00 PM CST]\nbuy milk on Thursday" },
    ]);
    expect((await search(h, "jerome")).matches).toEqual([]);
    expect((await search(h, "cst")).matches).toEqual([]);
    const [found] = (await search(h, "THURSDAY")).matches;
    expect(found).toMatchObject({
      role: "user",
      snippet: "buy milk on Thursday",
      timestamp: 1_000,
    });
    expect(found!.snippet.slice(found!.matchStart, found!.matchStart + found!.matchLength)).toBe(
      "Thursday",
    );
  });

  it("cuts a long message around the match, and still points at it", async () => {
    const h = await open();
    await conversation(h, [{ user: `${"a".repeat(200)} needle ${"b".repeat(200)}` }]);
    const [found] = (await search(h, "needle")).matches;
    expect(found!.snippet.startsWith("…")).toBe(true);
    expect(found!.snippet.endsWith("…")).toBe(true);
    expect(found!.snippet.slice(found!.matchStart, found!.matchStart + found!.matchLength)).toBe(
      "needle",
    );
  });

  it("reads every conversation in turn, so one long old chat can't hide a newer one", async () => {
    const h = await open();
    const quiet = await conversation(h, [{ user: "the rare word" }]);
    const busy = await conversation(
      h,
      Array.from({ length: 120 }, (_, index) => ({ user: `filler ${index}` })),
    );
    // The busy chat is newer, so it's read first, but only a page: the older quiet chat is read in the same round,
    // long before the busy chat's 120 entries are.
    const found = await search(h, "rare", { maxEntriesScanned: 60 });
    expect(found.matches.map(({ conversationId }) => conversationId)).toEqual([quiet.id]);
    expect(found.scanLimitHit).toBe(true);
    expect(busy.id).toBeGreaterThan(quiet.id);
  });

  it("keeps a newer second-page hit ahead of older first-page matches", async () => {
    const h = await open();
    await conversation(h, [{ user: "hit" }, { user: "hit" }]);
    const busy = await conversation(h, [
      { user: "hit" },
      ...Array.from({ length: 50 }, () => ({ user: "filler" })),
    ]);
    const result = await search(h, "hit", { maxMatches: 1 });
    expect(result.matches.map((match) => match.conversationId)).toEqual([busy.id]);
    expect(result.moreMatches).toBe(true);
  });

  it("reads MiPi first, then the newest conversations", async () => {
    const h = await open();
    const older = await conversation(h, [{ user: "plan one" }]);
    const main = await conversation(h, [{ user: "plan two" }]);
    const newer = await conversation(h, [{ user: "plan three" }]);
    await h.commit(async (tx) => {
      (await tx.doc(Bots)).mainId = main.id;
    }, ctx);
    // One entry read: MiPi's.
    const first = await search(h, "plan", { maxEntriesScanned: 1 });
    expect(first.matches.map(({ conversationId }) => conversationId)).toEqual([main.id]);
    // Two: then the newest.
    const second = await search(h, "plan", { maxEntriesScanned: 2 });
    expect(second.matches.map(({ conversationId }) => conversationId)).toEqual([newer.id, main.id]);
    expect(older.id).toBeLessThan(main.id);
  });

  it("tells more matches apart from a scan that stopped early", async () => {
    const h = await open();
    await conversation(
      h,
      Array.from({ length: 5 }, (_, index) => ({ user: `match ${index}` })),
    );
    const capped = await search(h, "match", { maxMatches: 3 });
    expect(capped).toMatchObject({ moreMatches: true, scanLimitHit: false });
    expect(capped.matches.map(({ snippet }) => snippet)).toEqual(["match 4", "match 3", "match 2"]);
    const stopped = await search(h, "match", { maxEntriesScanned: 2 });
    expect(stopped).toMatchObject({ moreMatches: false, scanLimitHit: true });
    const whole = await search(h, "match", { maxEntriesScanned: 6 });
    expect(whole).toMatchObject({ moreMatches: false, scanLimitHit: false });
    expect(whole.matches).toHaveLength(5);
  });

  it("matches what the owner reads of another sender's message, and names the sender, only when asked (MIPI-253)", async () => {
    const h = await open();
    const stamp = "[bot:MiPi · Thu, Dec 10, 2026, 15:00 CST]\n";
    const part = (name: string, conversationId: number, text: string) => ({
      from: { name, conversationId },
      text,
    });
    const id = await h.commit(async (tx) => {
      const chat = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const user = (content: string, data?: object) =>
        tx.appendEntry(UserEntry, chat.id, {
          model: [{ role: "user", content, timestamp: 1 }],
          ...(data === undefined ? {} : { data }),
        } as never);
      await user(`${stamp}<bot_message>\nCount the tulips\n</bot_message>`);
      await user(`${stamp}<bot_message>\nBoth reports\n</bot_message>`, {
        mipi: { type: "reply", parts: [part("Ann", 7, "Roses"), part("Ben", 8, "Lilies")] },
      });
      await user("[jerome · Thu, Dec 10, 2026, 15:00 CST]\nWhat is a <bot_message>?");
      return chat.id;
    }, ctx);
    const shown = async (term: string) =>
      (await search(h, term, { asShown: true })).matches.map(({ snippet, sender }) => ({
        snippet,
        sender,
      }));
    expect(await shown("tulips")).toEqual([
      { snippet: "Count the tulips", sender: { name: "MiPi" } },
    ]);
    // The tags only match where the owner typed them.
    expect(await shown("bot_message")).toEqual([
      { snippet: "What is a <bot_message>?", sender: undefined },
    ]);
    expect(await shown("lilies")).toEqual([
      { snippet: "Lilies", sender: { name: "Ben", conversationId: 8 } },
    ]);
    // One hit for an entry, whichever of its messages match.
    expect(await shown("s")).toHaveLength(3);
    // A bot's own search reads what the model read, as before.
    const { matches } = await search(h, "bot_message");
    expect(matches.map(({ conversationId }) => conversationId)).toEqual([id, id, id]);
    expect(matches.every(({ sender }) => sender === undefined)).toBe(true);
  });

  it("keeps the highlight inside the text when lowercasing would change its length (review of #149)", async () => {
    const h = await open();
    // "İ" lowercases to two code units: an offset from a lowercased copy would land past the end.
    await conversation(h, [{ user: "İİİİabc" }]);
    const [found] = (await search(h, "ABC")).matches;
    expect(found).toMatchObject({ snippet: "İİİİabc", matchStart: 4, matchLength: 3 });
    // Special characters are searched literally.
    await conversation(h, [{ user: "costs $5 (maybe)" }]);
    expect((await search(h, "$5 (may")).matches).toHaveLength(1);
  });

  it("reads every chat's newest page before the match cap stops it (review of #149)", async () => {
    const h = await open();
    const main = await conversation(
      h,
      Array.from({ length: 40 }, (_, index) => ({ user: `old tulip ${index}` })),
    );
    // The newest message of all, in a bot read after MiPi.
    const bot = await conversation(h, [{ user: "tulip today" }]);
    await h.commit(async (tx) => {
      (await tx.doc(Bots)).mainId = main.id;
    }, ctx);
    // MiPi is read first and alone holds more than the cap: the bot's newest page is still read in that round.
    const found = await search(h, "tulip", { maxMatches: 30 });
    expect(found.moreMatches).toBe(true);
    expect(found.matches[0]).toMatchObject({ conversationId: bot.id, snippet: "tulip today" });
  });

  it("keeps an answer read just before the entry cap, when no turn is skipped (review of #149)", async () => {
    const h = await open();
    await conversation(h, [{ user: "hello", assistant: "the tulip answer" }]);
    // One entry read: the answer, newest; its turn's user entry is never reached.
    const found = await search(h, "tulip", { maxEntriesScanned: 1 });
    expect(found.matches.map(({ role }) => role)).toEqual(["assistant"]);
    expect(found.scanLimitHit).toBe(true);
  });
});
