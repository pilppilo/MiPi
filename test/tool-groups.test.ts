/**
 * Opt-in tool groups (MIPI-153 Milestone 3a): the per-bot switch behind Settings → Computers. Off for every bot, MiPi
 * included; the owner turns a group on for MiPi or a purpose bot; a cobot uses its bot's, and its stored tools follow
 * a toggle, a restore and the startup sync. Tested with a table whose group holds tools that exist today, since the
 * computers group's own tools come in Milestone 3b.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { configure, type ConversationId, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import { archiveBot, restoreBot } from "../src/agent/archive.ts";
import {
  createBot,
  createCobot,
  createSideChat,
  ensureBots,
  switchToolGroups,
} from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import {
  Bots,
  clearBotFields,
  ConversationMeta,
  setProfile,
  syncProfileTools,
  toolGroupsOf,
} from "../src/agent/conversations.ts";
import { Profiles, type ProfileTable } from "../src/agent/profiles.ts";
import { AgentSettings } from "../src/agent/settings.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import { parseClientCommand } from "../src/protocol.ts";

const ctx = BACKGROUND_CONTEXT;

/** The real table, with the `computers` group holding a tool each profile doesn't otherwise offer. */
const TABLE: ProfileTable = {
  ...PROFILE_TABLE,
  default: { ...PROFILE_TABLE.default, toolGroups: { computers: ["list_bots"] } },
  main: { ...PROFILE_TABLE.main, toolGroups: { computers: ["list_cobots"] } },
};

async function open() {
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    profiles: TABLE,
  });
  const harness = await Harness.open(
    new MemoryStorage(),
    { ...composition.options, onWake: () => {} },
    ctx,
  );
  const profiles = composition.profiles;
  await ensureBots(harness, profiles, 0);
  const main = await harness.commit(
    async (tx) => (await tx.doc(Bots)).mainId! as ConversationId,
    ctx,
  );
  const tools = async (id: ConversationId) =>
    (await (await harness.conversation(id, ctx))!.agent(ctx)).tools.map(({ name }) => name);
  const bot = await harness.commit(
    (tx) =>
      createBot(
        tx,
        { kind: "bot", name: "Builder", purpose: "Build.", profile: "default", createdBy: "owner" },
        profiles,
      ),
    ctx,
  );
  const cobot = await harness.commit(
    (tx) =>
      createCobot(tx, bot, { name: "Helper", purpose: "Help.", profile: "default" }, profiles),
    ctx,
  );
  const toggle = (id: ConversationId, on: boolean) =>
    harness.commit((tx) => switchToolGroups(tx, id, { computers: on }, profiles), ctx);
  return { harness, profiles, main, bot, cobot, tools, toggle };
}

describe("opt-in tool groups (MIPI-153)", () => {
  it("are off for every bot, MiPi included, until the owner turns them on; a cobot follows its bot", async () => {
    const { harness, main, bot, cobot, tools, toggle } = await open();
    try {
      expect(await tools(main)).not.toContain("list_cobots");
      expect(await tools(bot)).not.toContain("list_bots");
      expect(await tools(cobot)).not.toContain("list_bots");

      await toggle(bot, true);
      // Last, after every other tool: the prefix before them stays as it was.
      expect((await tools(bot)).at(-1)).toBe("list_bots");
      expect((await tools(cobot)).at(-1)).toBe("list_bots");
      expect(await tools(main)).not.toContain("list_cobots");
      await toggle(main, true);
      expect((await tools(main)).at(-1)).toBe("list_cobots");

      await toggle(bot, false);
      expect(await tools(bot)).not.toContain("list_bots");
      expect(await tools(cobot)).not.toContain("list_bots");
      const meta = await harness.commit(
        async (tx) => ({ ...(await tx.doc(ConversationMeta, bot)) }),
        ctx,
      );
      expect(meta.toolGroups).toBeUndefined();
    } finally {
      await harness.close(ctx);
    }
  });

  it("gives a new cobot its bot's groups, and a restored one its bot's groups as they are now", async () => {
    const { harness, profiles, bot, cobot, tools, toggle } = await open();
    try {
      await toggle(bot, true);
      const fresh = await harness.commit(
        (tx) =>
          createCobot(tx, bot, { name: "Fresh", purpose: "New.", profile: "default" }, profiles),
        ctx,
      );
      expect((await tools(fresh)).at(-1)).toBe("list_bots");

      // Archived alone while its bot is live; the owner turns the group off meanwhile.
      await harness.commit((tx) => archiveBot(tx, cobot, 1), ctx);
      await toggle(bot, false);
      expect((await tools(cobot)).at(-1)).toBe("list_bots");
      await harness.commit((tx) => restoreBot(tx, cobot, profiles), ctx);
      expect(await tools(cobot)).not.toContain("list_bots");
    } finally {
      await harness.close(ctx);
    }
  });

  it("gives cobots restored with their bot its groups as they are then", async () => {
    const { harness, profiles, bot, cobot, tools, toggle } = await open();
    try {
      await toggle(bot, true);
      await harness.commit((tx) => archiveBot(tx, bot, 1), ctx);
      // Not reachable from the web while archived; changed here to show the restore re-applies them anyway.
      await harness.commit(async (tx) => {
        delete (await tx.doc(ConversationMeta, bot)).toolGroups;
      }, ctx);
      expect((await tools(cobot)).at(-1)).toBe("list_bots");
      await harness.commit((tx) => restoreBot(tx, bot, profiles), ctx);
      expect(await tools(cobot)).not.toContain("list_bots");
    } finally {
      await harness.close(ctx);
    }
  });

  it("is kept by the startup sync, which never strips a group from a bot or its cobots", async () => {
    const { harness, profiles, bot, cobot, tools, toggle } = await open();
    try {
      await toggle(bot, true);
      // As a build without the group left them, and a profile's tools changed since.
      for (const id of [bot, cobot]) {
        await harness.commit(
          (tx) => configure(tx, id, { tools: profiles.toolsFor("default") }),
          ctx,
        );
      }
      await harness.commit(async (tx) => {
        delete (await tx.doc(AgentSettings)).profileTools;
      }, ctx);
      const changed = await syncProfileTools(harness, profiles);
      expect(changed).toEqual(expect.arrayContaining([bot, cobot]));
      expect((await tools(bot)).at(-1)).toBe("list_bots");
      expect((await tools(cobot)).at(-1)).toBe("list_bots");
      // Then nothing to do.
      await harness.commit(async (tx) => {
        delete (await tx.doc(AgentSettings)).profileTools;
      }, ctx);
      expect(await syncProfileTools(harness, profiles)).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("drops a bot's groups its new profile lacks, with its cobots', and never turns them back on (review)", async () => {
    const { harness, profiles, bot, cobot, tools, toggle } = await open();
    const groupsOf = (id: ConversationId) =>
      harness.commit(async (tx) => (await tx.doc(ConversationMeta, id)).toolGroups?.slice(), ctx);
    try {
      await toggle(bot, true);
      expect((await tools(cobot)).at(-1)).toBe("list_bots");
      // To "Just chat": the bot has no groups and its cobot loses the group's tools in the same commit.
      await harness.commit((tx) => setProfile(tx, bot, "empty", profiles), ctx);
      expect(await groupsOf(bot)).toBeUndefined();
      expect(await tools(cobot)).not.toContain("list_bots");
      // Back on default: still off until the owner turns it on.
      await harness.commit((tx) => setProfile(tx, bot, "default", profiles), ctx);
      expect(await groupsOf(bot)).toBeUndefined();
      expect(await tools(bot)).not.toContain("list_bots");
      expect(await tools(cobot)).not.toContain("list_bots");
      // The web's order: the profile first, then the group, in one commit.
      await harness.commit((tx) => setProfile(tx, bot, "empty", profiles), ctx);
      await harness.commit(async (tx) => {
        await setProfile(tx, bot, "default", profiles);
        await switchToolGroups(tx, bot, { computers: true }, profiles);
      }, ctx);
      expect(await groupsOf(bot)).toEqual(["computers"]);
      expect((await tools(cobot)).at(-1)).toBe("list_bots");
    } finally {
      await harness.close(ctx);
    }
  });

  it("refuses a cobot, a side chat, a fork, an unknown group and a profile without it", async () => {
    const { harness, profiles, bot, cobot } = await open();
    const refusal = (id: ConversationId, change: Record<string, boolean>) =>
      harness
        .commit((tx) => switchToolGroups(tx, id, change, profiles), ctx)
        .then(
          () => undefined,
          (error: Error) => error.message,
        );
    try {
      expect(await refusal(cobot, { computers: true })).toMatch(/A cobot uses its bot's/);
      const side = await harness.commit(
        (tx) => createSideChat(tx, "Side", "default", profiles),
        ctx,
      );
      expect(await refusal(side, { computers: true })).toMatch(/Only MiPi and purpose bots/);
      expect(await refusal(bot, { other: true })).toMatch(/no other tools/);
      // Turning off a group it never had is no change.
      expect(await refusal(bot, { other: false })).toBeUndefined();
      await harness.commit(async (tx) => {
        await switchToolGroups(tx, bot, { computers: false }, profiles);
      }, ctx);
      // On "Just chat": the profile declares no group.
      const plain = await harness.commit(
        (tx) =>
          createBot(
            tx,
            { kind: "bot", name: "Plain", purpose: "Chat.", profile: "empty", createdBy: "owner" },
            profiles,
          ),
        ctx,
      );
      expect(await refusal(plain, { computers: true })).toMatch(/empty profile has no computers/);
      // A fork drops the groups with its other bot fields.
      await harness.commit((tx) => switchToolGroups(tx, bot, { computers: true }, profiles), ctx);
      const forked = await harness.commit(async (tx) => {
        const meta = { ...(await tx.doc(ConversationMeta, bot)) };
        clearBotFields(meta);
        return { meta, groups: await toolGroupsOf(tx, meta) };
      }, ctx);
      expect(forked.meta.toolGroups).toBeUndefined();
      expect(forked.groups).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("checks a group's tools like the profile's own, and puts every group in the digest", () => {
    const tools = composeMipi({ profiles: TABLE }).profiles;
    expect(tools.groupsOf("default")).toEqual(["computers"]);
    expect(tools.groupsOf("empty")).toEqual([]);
    expect(tools.toolsFor("default", "chat", ["computers"]).map(({ name }) => name)).not.toContain(
      "list_bots",
    );
    expect(tools.digest()).not.toBe(composeMipi().profiles.digest());
    expect(
      () =>
        new Profiles(
          { ...TABLE, default: { ...TABLE.default, toolGroups: { "Bad Id": [] } } },
          new Map(),
        ),
    ).toThrow(/tool group "Bad Id"/);
    // The real table: off by default, declared on default and main only.
    expect(composeMipi().profiles.groupsOf("default")).toEqual(["computers"]);
    expect(composeMipi().profiles.groupsOf("main")).toEqual(["computers"]);
    expect(composeMipi().profiles.groupsOf("pidu")).toEqual([]);
  });

  it("takes toolGroups on conversation.configure", () => {
    const command = (toolGroups: unknown) =>
      parseClientCommand(
        JSON.stringify({
          type: "conversation.configure",
          requestId: "r",
          conversationId: 4,
          toolGroups,
        }),
      );
    expect(command({ computers: true })).toMatchObject({ toolGroups: { computers: true } });
    for (const bad of [{}, { computers: "on" }, { "Not ok": true }, [], "computers"]) {
      expect(() => command(bad), JSON.stringify(bad)).toThrow();
    }
  });
});
