import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { configure, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import {
  boundConversation,
  ConversationMeta,
  profileOf,
  setProfile,
  startingProfile,
  syncProfileTools,
} from "../src/agent/conversations.ts";
import { composeMipi, createHarnessOptions } from "../src/agent/composition.ts";
import { createBot, createCobot } from "../src/agent/bots.ts";
import { PROFILES } from "./mipi.ts";
import { AgentSettings } from "../src/agent/settings.ts";
import {
  PROFILE_NAMES,
  profileOrDefault,
  type ProfileName,
  Profiles,
} from "../src/agent/profiles.ts";
import type { ToolRegistration } from "../src/agent/pi/durable.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { OPTIONAL_EXTENSIONS } from "../src/extensions/optional.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";

const ctx = BACKGROUND_CONTEXT;

/** What one request offered the model, replayed from its system messages: the tool names and the prompt text. */
function offered(messages: readonly Message[]): { tools: string[]; prompt: string } {
  const tools = new Set<string>();
  const text: string[] = [];
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    text.push(
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    );
    text.push(
      ...Object.entries(message.sections ?? {}).map(([name, body]) => `${name}\n${body ?? ""}`),
    );
  }
  return { tools: [...tools].sort(), prompt: text.join("\n") };
}

async function openRecording(profile?: ProfileName) {
  const requests: Message[][] = [];
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 10 }, () => (context) => {
      requests.push(structuredClone(context.messages));
      return fauxAssistantMessage([fauxText("ok")]);
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(
    new MemoryStorage(),
    createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" }, profile }),
    ctx,
  );
  return { harness, requests };
}

describe("tool profiles", () => {
  it("reserves main when configuration asks to use it as a default", async () => {
    expect(profileOrDefault("main")).toBe("default");
    const { harness } = await openRecording("main");
    try {
      const root = await harness.root(ctx);
      expect(profileOf(await harness.snapshot(ConversationMeta, root.id, ctx))).toBe("default");
      expect((await root.agent(ctx)).tools.map(({ name }) => name)).not.toContain("create_bot");
    } finally {
      await harness.close(ctx);
    }
  });
  it("offers a tool that writes outside MiPi outside main only if core decides it or it asks the owner first", () => {
    const { profiles } = composeMipi();
    for (const name of PROFILE_NAMES.filter((name) => name !== "main")) {
      for (const tool of [...profiles.toolsFor(name), ...profiles.toolsFor(name, "bot")]) {
        if (tool.writesOutside === true)
          expect(tool.action ?? tool.approval, tool.name).toBeDefined();
      }
    }

    const outside = (approval?: ToolRegistration["approval"]): ToolRegistration => ({
      name: "post",
      description: "Post somewhere",
      parameters: { type: "object", properties: {} },
      replay: "unsafe",
      writesOutside: true,
      ...(approval === undefined ? {} : { approval }),
      execute: async () => ({ output: [] }),
    });
    const table = (tools: readonly string[], botTools: readonly string[] = []) => ({
      ...PROFILE_TABLE,
      default: { ...PROFILE_TABLE.default, tools, botTools },
    });
    // Ungated: refused in default, as a bot tool too; allowed in main, which only MiPi runs on.
    expect(() => new Profiles(table(["post"]), new Map([["post", outside()]]))).toThrow(
      /Profile "default" offers "post", which writes outside MiPi without asking/,
    );
    expect(() => new Profiles(table([], ["post"]), new Map([["post", outside()]]))).toThrow(
      /writes outside MiPi/,
    );
    expect(
      () =>
        new Profiles(
          { ...PROFILE_TABLE, main: { ...PROFILE_TABLE.main, tools: ["post"] } },
          new Map([["post", outside()]]),
        ),
    ).not.toThrow();
    // Gated: allowed anywhere.
    const gated = outside({
      kind: "gate",
      describe: () => ({ summary: "Post", reason: "It is public" }),
    });
    expect(() => new Profiles(table(["post"]), new Map([["post", gated]]))).not.toThrow();
    // Decided by core: allowed anywhere too.
    const declared: ToolRegistration = { ...outside(), action: () => ({ kind: "change" }) };
    expect(() => new Profiles(table(["post"]), new Map([["post", declared]]))).not.toThrow();
  });

  it("lists the tools that stop work before the ones that archive (MIPI-183)", () => {
    const { main } = PROFILE_TABLE;
    const botTools = PROFILE_TABLE.default.botTools!;
    expect(main.tools).toEqual(
      expect.arrayContaining(["stop_bot_run", "stop_cobot_run", "archive_bot"]),
    );
    expect(main.tools).not.toContain("stop_bot");
    for (const stop of ["stop_bot_run", "stop_cobot_run"]) {
      expect(main.tools.indexOf(stop), stop).toBeLessThan(main.tools.indexOf("archive_bot"));
    }
    expect(botTools).toEqual(expect.arrayContaining(["stop_cobot_run", "archive_cobot"]));
    expect(botTools.indexOf("stop_cobot_run")).toBeLessThan(botTools.indexOf("archive_cobot"));
  });

  it("offers managing plugs only to MiPi and purpose bots, asking first (MIPI-142, MIPI-144)", () => {
    const manage = ["plug_directory", "plug_add", "plug_connect", "plug_update", "plug_remove"];
    expect(PROFILE_TABLE.default.tools).not.toEqual(expect.arrayContaining([manage[0]]));
    expect(PROFILE_TABLE.default.botScopedTools).not.toEqual(expect.arrayContaining([manage[0]]));
    expect(PROFILE_TABLE.default.botTools).toEqual(expect.arrayContaining(manage));
    expect(PROFILE_TABLE.main.tools).toEqual(expect.arrayContaining(manage));
    for (const name of ["empty", "pidu"] as const) {
      for (const tool of manage) expect(PROFILE_TABLE[name].tools).not.toContain(tool);
    }
    for (const tool of manage.filter((name) => name !== "plug_directory")) {
      const registered = PROFILES.toolsFor("main").find(({ name }) => name === tool);
      expect(registered?.writesOutside, tool).toBe(true);
      expect(registered?.approval?.kind, tool).toBe("self");
      expect(registered?.replay, tool).toBe("unsafe");
    }
    // The directory only reads MiPi's own static list: safe to replay, nothing written, no card.
    const directory = PROFILES.toolsFor("main").find(({ name }) => name === "plug_directory");
    expect(directory?.replay).toBe("safe");
    expect(directory?.writesOutside).toBeFalsy();
    expect(directory?.approval).toBeUndefined();
  });

  it("offers the plug tools only to bots: bot-scoped on default, in main, never in empty or pidu (MIPI-139)", () => {
    const plugs = ["plug_list", "plug_schema", "plug_call"];
    expect(PROFILE_TABLE.default.tools).not.toEqual(expect.arrayContaining([plugs[0]]));
    expect(PROFILE_TABLE.default.botScopedTools).toEqual(expect.arrayContaining(plugs));
    expect(PROFILE_TABLE.main.tools).toEqual(expect.arrayContaining(plugs));
    for (const name of ["empty", "pidu"] as const) {
      for (const tool of plugs)
        expect(PROFILE_TABLE[name].tools, `${name} ${tool}`).not.toContain(tool);
    }
    // plug_call writes outside MiPi, so it asks the owner first (a self approval).
    const call = PROFILES.toolsFor("main").find(({ name }) => name === "plug_call");
    expect(call?.writesOutside).toBe(true);
    expect(call?.approval?.kind).toBe("self");
  });

  it("offers the lookup of what is off to every chat with tools, and never on Just chat (MIPI-237)", () => {
    for (const profile of ["default", "main", "pidu"] as const) {
      expect(PROFILE_TABLE[profile].tools, profile).toContain("mipi_status");
    }
    for (const kind of [undefined, "chat", "cobot", "bot", "main"] as const) {
      expect(PROFILES.toolsFor("empty", kind)).toEqual([]);
    }
  });

  const COMPUTERS = [
    "computer_list",
    "computer_files",
    "computer_use",
    "read",
    "edit",
    "write",
    "bash",
    "powershell",
    "computer_folders",
    "computer_setup",
    "computer_add_folder",
  ];
  const KINDS = [undefined, "main", "bot", "cobot", "chat"] as const;
  const computersOf = (
    profile: ProfileName,
    kind: (typeof KINDS)[number],
    groups: readonly string[],
  ) =>
    PROFILES.toolsFor(profile, kind, groups)
      .map(({ name }) => name)
      .filter((name) => COMPUTERS.includes(name));

  it("offers the computer tools, Pi's coding tools among them, only through their opt-in group (MIPI-153)", () => {
    const offering = [
      ["main", "main"],
      ["default", "bot"],
      ["default", "cobot"],
    ] as const;
    for (const profile of PROFILE_NAMES) {
      for (const kind of KINDS) {
        const what = `${profile} ${kind}`;
        expect(computersOf(profile, kind, []), what).toEqual([]);
        // A side chat, a fork and a chat from before bots act for no bot; `empty` and `pidu` declare no group.
        const offers =
          (profile === "default" || profile === "main") && kind !== undefined && kind !== "chat";
        expect(computersOf(profile, kind, ["computers"]), what).toEqual(offers ? COMPUTERS : []);
      }
    }
    for (const [profile, kind] of offering) {
      expect(computersOf(profile, kind, ["computers"])).toHaveLength(11);
    }
    for (const profile of ["empty", "pidu"] as const) {
      expect(PROFILES.groupsOf(profile)).not.toContain("computers");
    }
  });

  it("has the computer tools that change something ask first, one at a time, and never replay", () => {
    const tools = new Map(
      PROFILES.toolsFor("default", "bot", ["computers"]).map((tool) => [tool.name, tool]),
    );
    for (const name of ["edit", "write", "bash", "powershell"]) {
      expect(tools.get(name), name).toMatchObject({
        writesOutside: true,
        replay: "unsafe",
        approval: { kind: "self" },
        executionMode: "sequential",
      });
    }
    for (const name of ["read", "computer_list", "computer_files", "computer_use"]) {
      expect(tools.get(name)?.writesOutside, name).toBeUndefined();
      expect(tools.get(name)?.approval, name).toBeUndefined();
      expect(tools.get(name)?.replay, name).toBe("safe");
    }
    // Choosing a folder comes before the calls after it; reads alone still run side by side.
    expect(tools.get("computer_use")?.executionMode).toBe("sequential");
    expect(tools.get("read")?.executionMode).toBeUndefined();
  });

  it("registers Pi's coding tools nowhere but in the computers extension (MIPI-153)", () => {
    const coding = ["read", "edit", "write", "bash", "powershell"];
    for (const extension of [...BUILT_IN_EXTENSIONS, ...OPTIONAL_EXTENSIONS]) {
      const names = (extension.pi?.tools ?? []).map(({ name }) => name);
      expect(
        names.filter((name) => coding.includes(name)),
        extension.name,
      ).toEqual(extension.name === "computers" ? coding : []);
    }
  });

  it("offers the browser only on main, where only turning it on, typing and signing in can ask (MIPI-118, MIPI-202)", () => {
    const browser = [
      "browser_open",
      "browser_snapshot",
      "browser_click",
      "browser_type",
      "browser_screenshot",
      "browser_ask_owner",
      "browser_sign_in",
    ];
    expect(PROFILE_TABLE.main.tools).toEqual(expect.arrayContaining(browser));
    for (const name of PROFILE_NAMES.filter((name) => name !== "main")) {
      const offered = [...PROFILES.toolsFor(name), ...PROFILES.toolsFor(name, "bot")].map(
        (tool) => tool.name,
      );
      for (const tool of browser) expect(offered, `${name} ${tool}`).not.toContain(tool);
    }
    const writes = PROFILES.toolsFor("main")
      .filter(({ name }) => browser.includes(name))
      .filter(({ writesOutside }) => writesOutside === true)
      .map(({ name }) => name);
    expect(writes).toEqual(["browser_open", "browser_click", "browser_type", "browser_sign_in"]);
    // `Profiles` would let each be offered anywhere (an action or a card), so the table keeps them on main.
    const cards = PROFILES.toolsFor("main")
      .filter(({ name }) => browser.includes(name))
      .filter(({ approval }) => approval !== undefined)
      .map(({ name }) => name);
    expect(cards.sort()).toEqual([
      "browser_ask_owner",
      "browser_open",
      "browser_sign_in",
      "browser_type",
    ]);
  });

  it("never shows a card for reading a page (MIPI-202)", () => {
    const fetch = PROFILES.toolsFor("main").find(({ name }) => name === "web_fetch");
    expect(fetch?.approval).toBeUndefined();
    expect(fetch?.action).toBeDefined();
  });

  it.each(PROFILE_NAMES)("offers a %s conversation exactly its profile's tools", async (name) => {
    const { harness, requests } = await openRecording();
    try {
      const conversation = await harness.createConversation(
        { ownership: { kind: "ownerless" } },
        ctx,
      );
      await harness.commit(async (tx) => {
        // Only MiPi runs on `main` (COD-197): this conversation plays it. Only a relay chat from before bots keeps
        // `pidu`: this one plays that.
        const meta = await tx.doc(ConversationMeta, conversation.id);
        if (name === "main") meta.kind = "main";
        if (name === "pidu") meta.profile = "pidu";
        await setProfile(tx, conversation.id, name, PROFILES);
      }, ctx);
      await (await conversation.submit({ type: "input", content: "hi" }, ctx)).wait(ctx);

      const { tools, prompt } = offered(requests.at(-1)!);
      expect(tools).toEqual([...PROFILE_TABLE[name].tools].sort());
      // Pi Durable's optional extras never come in on their own.
      expect(tools).not.toEqual(expect.arrayContaining(["codemode"]));
      for (const builtIn of ["read", "write", "edit", "bash", "powershell", "search_tools"]) {
        expect(tools).not.toContain(builtIn);
      }
      expect(prompt).not.toMatch(/codemode|searchTools|tool search/i);
      expect(profileOf(await harness.snapshot(ConversationMeta, conversation.id, ctx))).toBe(name);
    } finally {
      await harness.close(ctx);
    }
  });

  it("offers an empty conversation no tools", async () => {
    const { harness, requests } = await openRecording("empty");
    try {
      const root = await harness.root(ctx);
      await (await root.submit({ type: "input", content: "hi" }, ctx)).wait(ctx);
      expect(offered(requests[0]!).tools).toEqual([]);
      expect(profileOf(await harness.snapshot(ConversationMeta, root.id, ctx))).toBe("empty");
    } finally {
      await harness.close(ctx);
    }
  });

  it("starts new conversations on the configured profile and switches from the next request", async () => {
    const { harness, requests } = await openRecording();
    try {
      const root = await harness.root(ctx);
      await (await root.submit({ type: "input", content: "one" }, ctx)).wait(ctx);
      expect(offered(requests[0]!).tools).toEqual([
        // A conversation that acts for no bot never sees the vault's tools (MIPI-136).
        "forget",
        "mipi_status",
        "remember",
        "schedule",
        "search_history",
        "update_plan",
        "web_fetch",
        "web_search",
      ]);

      await harness.commit((tx) => setProfile(tx, root.id, "empty", PROFILES), ctx);
      await (await root.submit({ type: "input", content: "two" }, ctx)).wait(ctx);
      expect(offered(requests[1]!).tools).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("binds a channel key to one conversation on its starting profile", async () => {
    const { harness } = await openRecording();
    try {
      // Every door starts a conversation on the configured profile, the relay too (COD-197).
      const relay = startingProfile("relay", "default");
      expect(relay).toBe("default");
      const first = await harness.commit(
        (tx) => boundConversation(tx, "relay:pidu", relay, PROFILES),
        ctx,
      );
      const again = await harness.commit(
        (tx) => boundConversation(tx, "relay:pidu", relay, PROFILES),
        ctx,
      );
      expect(again).toBe(first);
      expect(profileOf(await harness.snapshot(ConversationMeta, first, ctx))).toBe("default");

      const fresh = await harness.commit(
        (tx) => boundConversation(tx, "relay:pidu", relay, PROFILES, { rebind: true }),
        ctx,
      );
      expect(fresh).not.toBe(first);
      expect(
        await harness.commit((tx) => boundConversation(tx, "relay:pidu", relay, PROFILES), ctx),
      ).toBe(fresh);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("profile tools at startup", () => {
  it("offers a purpose bot its bot tools on default, never its cobot, and syncs them back (COD-233)", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const harness = await Harness.open(
      new MemoryStorage(),
      createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
      ctx,
    );
    const toolsOf = async (id: number) =>
      (await (await harness.conversation(id as never, ctx))!.agent(ctx)).tools
        .map(({ name }) => name)
        .sort();
    const everyday = [...PROFILE_TABLE.default.tools].sort();
    // A purpose bot and its cobot act for the bot (MIPI-136): both have the vault's tools; only the bot has bot tools.
    const withVault = [...everyday, ...PROFILE_TABLE.default.botScopedTools!].sort();
    const withBotTools = [
      ...withVault,
      "archive_cobot",
      "create_cobot",
      "list_cobots",
      "message_cobot",
      "stop_cobot_run",
      // Managing plugs from chat (MIPI-142, MIPI-144): the purpose bot, never its cobot.
      "plug_add",
      "plug_connect",
      "plug_directory",
      "plug_remove",
      "plug_update",
    ].sort();
    try {
      expect(PROFILES.toolsFor("default").map(({ name }) => name)).not.toContain("list_cobots");
      const bot = await harness.commit(
        (tx) =>
          createBot(
            tx,
            {
              kind: "bot",
              name: "Writer",
              purpose: "Write",
              profile: "default",
              createdBy: "owner",
            },
            PROFILES,
          ),
        ctx,
      );
      const cobot = await harness.commit(
        (tx) =>
          createCobot(tx, bot, { name: "Draft", purpose: "Draft.", profile: "default" }, PROFILES),
        ctx,
      );
      expect(await toolsOf(bot)).toEqual(withBotTools);
      expect(await toolsOf(cobot)).toEqual(withVault);
      // Switched to empty, the bot loses them with the rest; back on default, it has them again.
      await harness.commit((tx) => setProfile(tx, bot, "empty", PROFILES), ctx);
      expect(await toolsOf(bot)).toEqual([]);
      await harness.commit((tx) => setProfile(tx, bot, "default", PROFILES), ctx);
      expect(await toolsOf(bot)).toEqual(withBotTools);
      // As a build before bot tools left it: the startup sync gives the bot them, and leaves its cobot.
      await harness.commit(
        (tx) => configure(tx, bot, { tools: PROFILES.toolsFor("default") }),
        ctx,
      );
      await harness.commit(async (tx) => {
        delete (await tx.doc(AgentSettings)).profileTools;
      }, ctx);
      expect(await syncProfileTools(harness, PROFILES)).toEqual([bot]);
      expect(await toolsOf(bot)).toEqual(withBotTools);
      expect(await toolsOf(cobot)).toEqual(withVault);
    } finally {
      await harness.close(ctx);
    }
  });

  it("gives a conversation older than profiles its profile's tools, keeps its model, and then writes nothing", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const harness = await Harness.open(
      new MemoryStorage(),
      createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
      ctx,
    );
    try {
      // As an older build left it: named `default`, created with no tools, and a model of its own.
      const old = await harness.commit(async (tx) => {
        const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await configure(tx, id, { tools: [], model: { provider: "faux", modelId: "faux-2" } });
        (await tx.doc(ConversationMeta, id)).profile = "default";
        return id;
      }, ctx);
      // A plain chat stays plain: `empty` offers nothing, and nothing changes there.
      const plain = await harness.commit(async (tx) => {
        const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await setProfile(tx, id, "empty", PROFILES);
        return id;
      }, ctx);
      expect(await syncProfileTools(harness, PROFILES)).toEqual([old]);
      const agent = await (await harness.conversation(old, ctx))!.agent(ctx);
      expect(agent.tools.map(({ name }) => name).sort()).toEqual([
        // A conversation that acts for no bot never sees the vault's tools (MIPI-136).
        "forget",
        "mipi_status",
        "remember",
        "schedule",
        "search_history",
        "update_plan",
        "web_fetch",
        "web_search",
      ]);
      expect(agent.model).toEqual({ provider: "faux", modelId: "faux-2" });
      expect((await (await harness.conversation(plain, ctx))!.agent(ctx)).tools).toEqual([]);
      // Synced already, and the profiles haven't changed: the next start only reads one setting.
      await harness.commit(async (tx) => {
        await configure(tx, old, { tools: [] });
      }, ctx);
      expect(await syncProfileTools(harness, PROFILES)).toEqual([]);
      // A change to the profiles' tools (here, a forgotten digest) runs the pass again.
      await harness.commit(async (tx) => {
        delete (await tx.doc(AgentSettings)).profileTools;
      }, ctx);
      expect(await syncProfileTools(harness, PROFILES)).toEqual([old]);
      expect(await syncProfileTools(harness, PROFILES)).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });
});
