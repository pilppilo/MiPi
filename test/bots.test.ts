import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, Harness, type Storage } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import {
  botNameRefusal,
  COBOT_LIMIT,
  createBot,
  createCobot,
  createSideChat,
  ensureBots,
  liveBots,
  MAIN_BOT_NAME,
  renameBot,
} from "../src/agent/bots.ts";
import {
  Bots,
  boundConversation,
  ChannelBindings,
  ConversationMeta,
  profileRefusal,
  syncProfileTools,
} from "../src/agent/conversations.ts";
import { configure } from "../src/agent/pi/durable.ts";
import { AgentSettings } from "../src/agent/settings.ts";
import { resolveBotId } from "../src/agent/vault.ts";
import { archiveBot, restoreBot } from "../src/agent/archive.ts";
import { listVisible, OWNER_SCOPE } from "../src/agent/visibility.ts";
import { createHarnessOptions } from "../src/agent/composition.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import { PROFILES } from "./mipi.ts";

const ctx = BACKGROUND_CONTEXT;
const NOW = Date.UTC(2026, 10, 25, 12);

async function open(storage: Storage = new MemoryStorage()): Promise<Harness> {
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  return Harness.open(
    storage,
    createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
    ctx,
  );
}

const meta = (harness: Harness, id: number) =>
  harness.snapshot(ConversationMeta, id as ConversationId, ctx);

const bound = (harness: Harness, key: string) =>
  harness.commit((tx) => boundConversation(tx, key, "default", PROFILES), ctx);

describe("the main bot (COD-197)", () => {
  it("makes MiPi on main once, and never again", async () => {
    const harness = await open();
    try {
      expect(await ensureBots(harness, PROFILES, NOW)).toBe(true);
      const bots = (await harness.snapshot(Bots, ctx))!;
      expect(bots.madeAt).toBe(NOW);
      expect(await meta(harness, bots.mainId!)).toEqual({
        kind: "main",
        name: MAIN_BOT_NAME,
        profile: "main",
        createdBy: "owner",
      });
      // The only bot: the relay reaches MiPi too, until the owner points it at a bot of its own (COD-199).
      expect(bots.names).toEqual({ mipi: bots.mainId });

      // MiPi has its profile's tools and no instructions: its prompt is the one MiPi had before bots.
      const mipi = await (await harness.conversation(bots.mainId! as ConversationId, ctx))!.agent(
        ctx,
      );
      expect(mipi.tools.map(({ name }) => name)).toEqual([...PROFILE_TABLE.main.tools]);
      expect(mipi.instructions).toBeUndefined();

      // A later start finds it and makes nothing.
      expect(await ensureBots(harness, PROFILES, NOW + 1)).toBe(false);
      expect(await harness.snapshot(Bots, ctx)).toEqual(bots);
    } finally {
      await harness.close(ctx);
    }
  });

  it("archives every chat from before bots in the same commit, and never a bot", async () => {
    const harness = await open();
    try {
      const older = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
      const titled = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
      await harness.commit(async (tx) => {
        (await tx.doc(ConversationMeta, titled.id)).title = "Plan the week";
      }, ctx);
      await ensureBots(harness, PROFILES, NOW);
      expect((await meta(harness, older.id))?.archivedAt).toBe(NOW);
      expect(await meta(harness, titled.id)).toMatchObject({
        title: "Plan the week",
        archivedAt: NOW,
      });
      const { mainId } = (await harness.snapshot(Bots, ctx))!;
      expect((await meta(harness, mainId!))?.archivedAt).toBeUndefined();
    } finally {
      await harness.close(ctx);
    }
  });

  it("moves each door's older binding to its bot on first read, and keeps a binding chosen since", async () => {
    const harness = await open();
    try {
      // As 0.1.0 left them: every door on the one chat.
      const chat = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
      await harness.commit(async (tx) => {
        for (const key of ["web", "tg:4242", "relay:pidu"]) {
          (await tx.doc(ChannelBindings, key, null)).conversationId = chat.id;
        }
      }, ctx);
      // Before MiPi exists, a binding reads as it was.
      expect(await bound(harness, "tg:4242")).toBe(chat.id);

      await ensureBots(harness, PROFILES, NOW);
      const { mainId } = (await harness.snapshot(Bots, ctx))!;
      // Every door, the relay's too, reaches MiPi.
      expect(await bound(harness, "web")).toBe(mainId);
      expect(await bound(harness, "tg:4242")).toBe(mainId);
      expect(await bound(harness, "relay:pidu")).toBe(mainId);
      // A chat that never wrote before reaches MiPi too.
      expect(await bound(harness, "tg:777")).toBe(mainId);
      for (const key of ["web", "tg:4242", "relay:pidu", "tg:777"]) {
        expect(await harness.snapshot(ChannelBindings, key, ctx)).toMatchObject({ bots: true });
      }

      // A binding written since bots (as `/bot <name>` will) stays where it is, across a restart.
      const groceries = await harness.commit(
        (tx) =>
          createBot(
            tx,
            {
              kind: "bot",
              name: "Groceries",
              purpose: "Keep the shopping list.",
              profile: "default",
              createdBy: "owner",
            },
            PROFILES,
          ),
        ctx,
      );
      await harness.commit(async (tx) => {
        const binding = await tx.doc(ChannelBindings, "tg:4242", null);
        binding.conversationId = groceries;
        binding.bots = true;
      }, ctx);
      expect(await ensureBots(harness, PROFILES, NOW + 1)).toBe(false);
      expect(await bound(harness, "tg:4242")).toBe(groceries);
      // A purpose bot's purpose is its instructions.
      const agent = await (await harness.conversation(groceries, ctx))!.agent(ctx);
      expect(agent.instructions).toBe("Keep the shopping list.");
    } finally {
      await harness.close(ctx);
    }
  });

  it("fails clearly when a bound bot is gone, rather than start another chat", async () => {
    const harness = await open();
    try {
      await harness.commit(async (tx) => {
        (await tx.doc(Bots)).mainId = 999_999;
      }, ctx);
      await expect(bound(harness, "web")).rejects.toThrow("Conversation 999999 for web is missing");
    } finally {
      await harness.close(ctx);
    }
  });

  it("keeps main for MiPi alone, and pidu for the relay's chats from before bots", () => {
    expect(profileRefusal({ kind: "main", profile: "main" }, "main")).toBeUndefined();
    expect(profileRefusal({ kind: "main" }, "main")).toBeUndefined();
    expect(profileRefusal({ kind: "main", profile: "main" }, "default")).toBe(
      "MiPi always runs on the main profile.",
    );
    expect(profileRefusal({ kind: "bot" }, "main")).toBe("Only MiPi runs on the main profile.");
    expect(profileRefusal({}, "main")).toBe("Only MiPi runs on the main profile.");
    expect(profileRefusal({}, "empty")).toBeUndefined();
    // An older relay chat keeps `pidu` (the startup sync applies it again); nothing newly takes it.
    expect(profileRefusal({ profile: "pidu" }, "pidu")).toBeUndefined();
    expect(profileRefusal({ profile: "default" }, "pidu")).toBe(
      "pidu is kept for the relay's chats from before bots. Pick one of: default, empty.",
    );
    expect(profileRefusal({ kind: "bot" }, "pidu")).toBeDefined();
  });

  it("lets a bot make cobots of its own purpose and profile, capped and uniquely named (MIPI-136)", async () => {
    const harness = await open();
    try {
      const root = await harness.root(ctx);
      await ensureBots(harness, PROFILES, NOW);
      const { mainId, names } = (await harness.snapshot(Bots, ctx))!;
      const parent = await harness.commit(
        (tx) =>
          createBot(
            tx,
            {
              kind: "bot",
              name: "Garden",
              purpose: "Look after the garden.",
              profile: "empty",
              createdBy: "owner",
            },
            PROFILES,
          ),
        ctx,
      );
      const make = (bot: ConversationId, name: string, profile: "default" | "empty" = "empty") =>
        harness.commit(
          (tx) => createCobot(tx, bot, { name, purpose: `Water the ${name}.`, profile }, PROFILES),
          ctx,
        );
      const cobot = await make(parent, "MiPi");
      expect(await meta(harness, cobot)).toEqual({
        kind: "cobot",
        name: "MiPi",
        bot: parent,
        profile: "empty",
        purpose: "Water the MiPi.",
        createdBy: "bot:Garden",
      });
      const child = (await harness.conversation(cobot, ctx))!;
      expect((await child.agent(ctx)).instructions).toBe("Water the MiPi.");
      expect((await child.agent(ctx)).tools).toEqual([]);
      // A cobot's name is its bot's business: it leaves the bot index alone.
      await harness.commit((tx) => renameBot(tx, cobot, "Garden"), ctx);
      expect((await meta(harness, cobot))?.name).toBe("Garden");
      expect((await harness.snapshot(Bots, ctx))?.names).toEqual({ ...names, garden: parent });
      expect((await harness.commit(liveBots, ctx)).map(({ id }) => id)).toEqual([mainId, parent]);

      // MiPi's cobot on default acts for MiPi: it has the vault's tools, never MiPi's bot management.
      const mainCobot = await make(mainId! as ConversationId, "Roses", "default");
      expect(await meta(harness, mainCobot)).toMatchObject({
        kind: "cobot",
        profile: "default",
        createdBy: "bot:MiPi",
      });
      const tools = (await (await harness.conversation(mainCobot, ctx))!.agent(ctx)).tools.map(
        ({ name }) => name,
      );
      expect(tools).toContain("vault_list");
      expect(tools).not.toContain("create_cobot");
      expect(tools).not.toContain("create_bot");

      // Unique among the bot's live cobots, ignoring case; another bot's may share it.
      await expect(make(parent, " garden ")).rejects.toThrow(
        "There is already a live cobot named garden.",
      );
      await expect(
        harness.commit((tx) => renameBot(tx, mainCobot, "MIPI"), ctx),
      ).resolves.toBeUndefined();
      const tulips = await make(parent, "Tulips");
      await expect(harness.commit((tx) => renameBot(tx, tulips, "GARDEN"), ctx)).rejects.toThrow(
        "There is already a live cobot named GARDEN.",
      );
      // Refused: a cobot making cobots, a chat from before bots, a profile no picker offers.
      await expect(make(cobot, "Nested")).rejects.toThrow("A cobot can't make cobots of its own.");
      await expect(make(root.id, "Old chat")).rejects.toThrow(
        "Only MiPi or a live purpose bot can make cobots.",
      );
      await expect(
        harness.commit(
          (tx) => createCobot(tx, parent, { name: "Bad", purpose: "x", profile: "main" }, PROFILES),
          ctx,
        ),
      ).rejects.toThrow("main can't be a cobot's profile");

      // At most COBOT_LIMIT live cobots per bot; archiving one makes room.
      for (let index = 2; index < COBOT_LIMIT; index++) await make(parent, `Bed ${index}`);
      await expect(make(parent, "One too many")).rejects.toThrow(
        `Garden already has ${COBOT_LIMIT} live cobots.`,
      );
      await harness.commit((tx) => archiveBot(tx, tulips, NOW + 1), ctx);
      await make(parent, "One more");

      const visible = () =>
        harness.commit(async (tx) => (await listVisible(tx, OWNER_SCOPE)).map(({ id }) => id), ctx);
      expect(await visible()).toContain(cobot);
      await harness.commit((tx) => archiveBot(tx, parent, NOW + 2), ctx);
      expect(await visible()).not.toContain(cobot);
      await expect(make(parent, "Archived")).rejects.toThrow(
        "Only MiPi or a live purpose bot can make cobots.",
      );
      await harness.commit((tx) => restoreBot(tx, parent, PROFILES), ctx);
      expect(await visible()).toContain(cobot);
    } finally {
      await harness.close(ctx);
    }
  });

  it("opens side chats under no bot, with everyday tools but never the vault's or a bot's (MIPI-136)", async () => {
    const harness = await open();
    try {
      await ensureBots(harness, PROFILES, NOW);
      const chat = await harness.commit(
        (tx) => createSideChat(tx, " Notes ", "default", PROFILES),
        ctx,
      );
      expect(await meta(harness, chat)).toEqual({
        kind: "chat",
        name: "Notes",
        profile: "default",
        createdBy: "owner",
      });
      const tools = (await (await harness.conversation(chat, ctx))!.agent(ctx)).tools.map(
        ({ name }) => name,
      );
      expect(tools).toEqual([...PROFILE_TABLE.default.tools]);
      expect(tools.some((name) => name.startsWith("vault_") || name.startsWith("secret_"))).toBe(
        false,
      );
      // Its names needn't be unique; it renames as a side chat.
      await harness.commit((tx) => createSideChat(tx, "Notes", "empty", PROFILES), ctx);
      await harness.commit((tx) => renameBot(tx, chat, "Ideas"), ctx);
      expect((await meta(harness, chat))?.name).toBe("Ideas");
      await expect(
        harness.commit((tx) => createSideChat(tx, "  ", "default", PROFILES), ctx),
      ).rejects.toThrow("A side chat needs a name.");
    } finally {
      await harness.close(ctx);
    }
  });

  it("splits the side chats an older build stored as cobots, once (MIPI-136)", async () => {
    const harness = await open();
    try {
      await ensureBots(harness, PROFILES, NOW);
      const { mainId } = (await harness.snapshot(Bots, ctx))!;
      const bot = await harness.commit(
        (tx) =>
          createBot(
            tx,
            {
              kind: "bot",
              name: "Garden",
              purpose: "Garden.",
              profile: "default",
              createdBy: "owner",
            },
            PROFILES,
          ),
        ctx,
      );
      // As an older build left them: two side chats stored as cobots, one archived with its bot, on default's tools.
      const older = async (parent: number) =>
        harness.commit(async (tx) => {
          const id = await createSideChat(tx, "Old side chat", "default", PROFILES);
          const stored = await tx.doc(ConversationMeta, id);
          stored.kind = "cobot";
          stored.bot = parent;
          await configure(tx, id, { tools: PROFILES.toolsFor("default", "cobot") });
          return id;
        }, ctx);
      const live = await older(mainId!);
      const archived = await older(bot);
      await harness.commit(async (tx) => {
        await archiveBot(tx, bot, NOW + 1);
        delete (await tx.doc(Bots)).chatsSplitAt;
        delete (await tx.doc(AgentSettings)).profileTools;
      }, ctx);

      expect(await ensureBots(harness, PROFILES, NOW + 2)).toBe(false);
      expect((await harness.snapshot(Bots, ctx))?.chatsSplitAt).toBe(NOW + 2);
      for (const id of [live, archived]) {
        expect(await meta(harness, id)).toMatchObject({ kind: "chat", name: "Old side chat" });
        expect((await meta(harness, id))?.bot).toBeUndefined();
        expect(await harness.commit((tx) => resolveBotId(tx, id), ctx)).toBeUndefined();
      }
      // The startup sync takes the vault's tools away.
      expect((await syncProfileTools(harness, PROFILES)).sort()).toEqual([live, archived].sort());
      const tools = (await (await harness.conversation(live, ctx))!.agent(ctx)).tools.map(
        ({ name }) => name,
      );
      expect(tools).toEqual([...PROFILE_TABLE.default.tools]);
      // Archived with its bot, it now stays archived when the bot comes back, and comes back on its own.
      await harness.commit((tx) => restoreBot(tx, bot, PROFILES), ctx);
      expect((await meta(harness, archived))?.archivedAt).toBe(NOW + 1);
      await harness.commit((tx) => restoreBot(tx, archived, PROFILES), ctx);
      expect((await meta(harness, archived))?.archivedAt).toBeUndefined();
      // Archiving the bot again never takes a side chat with it.
      await harness.commit((tx) => archiveBot(tx, bot, NOW + 3), ctx);
      expect((await meta(harness, archived))?.archivedAt).toBeUndefined();

      // Once only: a cobot made since stays one.
      await harness.commit((tx) => restoreBot(tx, bot, PROFILES), ctx);
      const cobot = await harness.commit(
        (tx) =>
          createCobot(tx, bot, { name: "Worker", purpose: "Work.", profile: "empty" }, PROFILES),
        ctx,
      );
      await ensureBots(harness, PROFILES, NOW + 4);
      expect((await meta(harness, cobot))?.kind).toBe("cobot");
      expect((await harness.snapshot(Bots, ctx))?.chatsSplitAt).toBe(NOW + 2);
    } finally {
      await harness.close(ctx);
    }
  });

  it("names bots uniquely, ignoring case, in 1 to 40 characters", () => {
    const bots = { names: { mipi: 1, groceries: 2 } };
    expect(botNameRefusal(bots, "PiDu")).toBeUndefined();
    expect(botNameRefusal(bots, "  mipi ")).toBe("There is already a bot named mipi.");
    expect(botNameRefusal(bots, "GROCERIES", 2)).toBeUndefined();
    expect(botNameRefusal(bots, "   ")).toBe("A bot needs a name.");
    expect(botNameRefusal(bots, "x".repeat(40))).toBeUndefined();
    expect(botNameRefusal(bots, "x".repeat(41))).toBe("A bot's name is at most 40 characters.");
  });
});
