/**
 * What is off for a bot (MIPI-237): `mipi_status` on MiPi's real harness, with the computers' real runtime and the
 * browser's real meter on Durable Object SQL. Who may ask, what each feature says to each kind of chat, and that looking
 * it up changes nothing: no outside content, no prompt change.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, defineExtension, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BotWorkStarters } from "../src/agent/bot-hops.ts";
import {
  createBot,
  createCobot,
  createSideChat,
  ensureBots,
  switchToolGroups,
} from "../src/agent/bots.ts";
import { BrowserMeter } from "../src/agent/browser-meter.ts";
import { writeBrowserSettings } from "../src/agent/browser-settings.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots, ConversationMeta } from "../src/agent/conversations.ts";
import { NOOP_DIAG } from "../src/agent/diag.ts";
import type { MipiExtension } from "../src/agent/extensions.ts";
import { NOT_OWNERS_SETTINGS } from "../src/agent/permission.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import {
  MIPI_STATUS_TOOL_NAME,
  mipiStatusTool,
  STATUS_SECTION_TEXT,
  statusSection,
} from "../src/extensions/builtin/status/index.ts";
import { OPTIONAL_EXTENSIONS } from "../src/extensions/optional.ts";
import { ComputersRuntime } from "../src/extensions/optional/computers/relay.ts";
import { type PlugConfig, PlugsDoc } from "../src/extensions/optional/plugs/state.ts";
import { MIPI_VERSION } from "../src/version.ts";

/** As `vitest.config.ts` sets it: any 32 bytes. */
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const ALL = [...BUILT_IN_EXTENSIONS, ...OPTIONAL_EXTENSIONS];
const PC_FREE = /paired, online|re-?pair/iu;

type Call = readonly [tool: string, args: Parameters<typeof fauxToolCall>[1]];

interface Setup {
  readonly key?: string;
  /** False: the gateway isn't running. */
  readonly running?: boolean;
  /** The lane has a browser backend, whose every call fails the test. */
  readonly browser?: boolean;
  readonly extensions?: readonly MipiExtension[];
}

async function open(sql: SqlStorage, setup: Setup = {}) {
  const requests: Message[][] = [];
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let harness: Harness | undefined;
  const key = "key" in setup ? setup.key : KEY;
  const runtime = new ComputersRuntime({
    sql,
    readEnv: (name) => (name === "MIPI_VAULT_KEY" ? key : undefined),
    diag: NOOP_DIAG,
    get harness() {
      return harness!;
    },
    accept: () => {},
    sockets: () => {
      throw new Error("The lookup asked for a PC's sockets");
    },
    tags: () => [],
    autoResponseAt: () => undefined,
  });
  const meter = new BrowserMeter(sql);
  meter.ensureTables();
  /** A backend nobody may touch. */
  const untouchable = new Proxy(
    {},
    {
      get: (_target, name) => () => {
        throw new Error(`The lookup called the browser's ${String(name)}`);
      },
    },
  );
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: setup.extensions ?? ALL,
    gateway: (owner) => (owner === "computers" && setup.running !== false ? runtime : undefined),
    browserMeter: meter,
    readBinding: (name) =>
      setup.browser !== true
        ? undefined
        : name === "SANDBOX"
          ? { getByName: () => untouchable }
          : name === "MIPI_OWNER"
            ? "jerome"
            : undefined,
  });
  const { profiles } = composition;
  harness = await Harness.open(
    new MemoryStorage(),
    { ...composition.options, onWake: () => {} },
    ctx,
  );
  const opened = harness;
  await ensureBots(opened, profiles, 0);
  const main = (await opened.snapshot(Bots, ctx))!.mainId as ConversationId;
  const made = await opened.commit(async (tx) => {
    const bot = (name: string, profile: "default" | "empty" = "default") =>
      createBot(tx, { kind: "bot", name, purpose: "Work.", profile, createdBy: "owner" }, profiles);
    const research = await bot("Research");
    const kitchen = await bot("Kitchen");
    const quiet = await bot("Quiet", "empty");
    return { research, kitchen, quiet };
  }, ctx);
  const cobot = await opened.commit(
    (tx) =>
      createCobot(
        tx,
        made.research,
        { name: "Helper", purpose: "Help.", profile: "default" },
        profiles,
      ),
    ctx,
  );
  const side = await opened.commit((tx) => createSideChat(tx, "Side", "default", profiles), ctx);
  const ids = { main, ...made, cobot, side };

  let sequence = 0;
  /** One turn that makes `calls` one after another: each one's result, as the model got it. */
  const turn = async (
    id: ConversationId,
    calls: readonly Call[],
    { door = "web", starter }: { door?: string; starter?: "owner" | "owner-automated" } = {},
  ) => {
    const results: { text: string; isError: boolean }[] = [];
    const left = [...calls];
    faux.setResponses(
      Array.from({ length: calls.length + 1 }, () => ({ messages }: { messages: Message[] }) => {
        requests.push(structuredClone(messages));
        const last = messages.at(-1)!;
        if (last.role === "toolResult") {
          const text = last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
          results.push({ text, isError: last.isError });
        }
        const next = left.shift();
        return next === undefined
          ? fauxAssistantMessage([fauxText("Done.")])
          : fauxAssistantMessage([fauxToolCall(...next)], { stopReason: "toolUse" });
      }),
    );
    const chat = (await opened.conversation(id, ctx))!;
    const requestId = `${door}:${++sequence}`;
    const submitted = await opened.commit(async (tx) => {
      const admitted = await chat.admit(tx, { type: "input", content: "go", requestId });
      // Work another bot passed on, by who started it (MIPI-246).
      if (starter !== undefined) (await tx.doc(BotWorkStarters))[admitted] = starter;
      return admitted;
    }, ctx);
    await (await opened.submission(submitted, ctx))!.wait(ctx);
    await opened.waitForIdle(ctx);
    return results;
  };
  const ask = async (id: ConversationId, from: Parameters<typeof turn>[2] = {}) =>
    (await turn(id, [[MIPI_STATUS_TOOL_NAME, {}]], from))[0]!;
  return {
    composition,
    harness: opened,
    faux,
    ids,
    runtime,
    meter,
    requests,
    turn,
    ask,
    /** One feature's line for a chat. */
    line: async (id: ConversationId, label: string) =>
      (await ask(id)).text.split("\n").find((line) => line.startsWith(`- ${label}: `)),
    group: (id: ConversationId, on: boolean) =>
      opened.commit((tx) => switchToolGroups(tx, id, { computers: on }, profiles), ctx),
  };
}

let agents = 0;
const withAgent = (
  setup: Setup,
  work: (agent: Awaited<ReturnType<typeof open>>) => Promise<void>,
): Promise<void> =>
  runInDurableObject(env.AGENT.getByName(`status-${++agents}`), async (_instance, state) => {
    const agent = await open(state.storage.sql, setup);
    try {
      await work(agent);
    } finally {
      await agent.harness.close(ctx);
    }
  });

const plug = (name: string, bots: readonly number[]): PlugConfig =>
  ({
    id: `plg_${name.toLowerCase().padEnd(16, "0").slice(0, 16)}`,
    name,
    url: `https://${name.toLowerCase()}.example/mcp`,
    auth: { kind: "none" },
    bots: [...bots],
  }) as unknown as PlugConfig;

describe("Computers", () => {
  it("names each switch that is off, for MiPi and for a purpose bot, and where it is", () =>
    withAgent({}, async ({ ids, line, runtime, group }) => {
      for (const [id, name] of [
        [ids.main, "MiPi"],
        [ids.research, "Research"],
      ] as const) {
        const own = `the switch for ${name} under "Bots that may use them"`;
        runtime.store.setEnabled(false);
        const both = await line(id, "Computers");
        expect(both).toContain("- Computers: off. Two switches are off in Settings → Computers");
        expect(both).toContain("the main Computers switch, and");
        expect(both).toContain(own);

        runtime.store.setEnabled(true);
        const bots = await line(id, "Computers");
        expect(bots).toContain(`off. One switch is off in Settings → Computers: ${own}`);
        expect(bots).toContain("The main Computers switch is on.");

        runtime.store.setEnabled(false);
        await group(id, true);
        const main = await line(id, "Computers");
        expect(main).toContain(
          "off. One switch is off in Settings → Computers: the main Computers switch.",
        );
        expect(main).toContain(`The switch for ${name} is on.`);

        runtime.store.setEnabled(true);
        const on = await line(id, "Computers");
        expect(on).toContain("- Computers: on.");
        for (const text of [both, bots, main, on]) {
          // It contacts no PC, so it says nothing of one.
          expect(text).toContain("Whether a PC is paired or online isn't known from here.");
          expect(text).not.toMatch(PC_FREE);
        }
      }
    }));

  it("never sends the owner to a switch where Computers can't run", async () => {
    for (const setup of [{ key: undefined }, { key: "short" }, { running: false }]) {
      await withAgent(setup, async ({ ids, line, runtime }) => {
        for (const on of [false, true]) {
          runtime.store.setEnabled(on);
          const text = await line(ids.research, "Computers");
          expect(text).toContain("- Computers: unavailable.");
          expect(text).toContain("No switch in Settings changes that.");
          expect(text).not.toContain("Settings → Computers");
          expect(text?.includes("MIPI_VAULT_KEY")).toBe(setup.running !== false);
        }
      });
    }
  });

  it("says its state is unknown when it can't be read, and still tells the rest", () =>
    withAgent({}, async ({ ids, ask, runtime }) => {
      runtime.enabled = () => {
        throw new Error("storage");
      };
      const { text, isError } = await ask(ids.research);
      expect(isError).toBe(false);
      expect(text).toContain("- Computers: unknown.");
      expect(text).not.toContain("storage");
      expect(text).toContain("- Plugs: on.");
    }));

  it("points a cobot to its bot's switch, with what a cobot can't do even then", () =>
    withAgent({}, async ({ harness, ids, line, runtime, group }) => {
      runtime.store.setEnabled(true);
      const off = await line(ids.cobot, "Computers");
      expect(off).toContain("the switch for Research under");
      expect(off).not.toContain("Helper");
      await group(ids.research, true);
      const on = await line(ids.cobot, "Computers");
      expect(on).toContain("- Computers: on.");
      for (const text of [off, on]) expect(text).toContain("can't help pair a PC or add a folder");

      await harness.commit(async (tx) => {
        (await tx.doc(ConversationMeta, ids.research)).archivedAt = 1;
      }, ctx);
      expect(await line(ids.cobot, "Computers")).toContain(
        "- Computers: unavailable. This cobot's bot is archived or gone",
      );
    }));
});

describe("the other features", () => {
  it("names a plug only other bots have to MiPi alone, and gives the others no hint (decided by the owner)", () =>
    withAgent({}, async ({ harness, ids, ask }) => {
      const before = {
        research: (await ask(ids.research)).text,
        cobot: (await ask(ids.cobot)).text,
      };
      expect((await ask(ids.main)).text).not.toContain("not given to you");
      await harness.commit(async (tx) => {
        (await tx.doc(PlugsDoc)).plugs = [
          plug("Depot", [ids.kitchen]),
          plug("Shared", [ids.main, ids.research]),
          plug("Spare", []),
        ];
      }, ctx);
      const main = (await ask(ids.main)).text;
      expect(main).toContain('"Depot" (only Kitchen)');
      expect(main).toContain('"Spare" (no active bot has it)');
      expect(main).not.toContain("Shared");
      // Not an address, which a plug's own line in Settings has.
      expect(main).not.toContain("depot.example");
      // The very same words: nothing to tell that there is one.
      expect((await ask(ids.research)).text).toBe(before.research);
      expect((await ask(ids.cobot)).text).toBe(before.cobot);
      expect(before.cobot).toContain("A cobot can't add or change one.");
    }));

  it("says why MiPi's browser can't be used, without asking a backend or billing", async () => {
    await withAgent({}, async ({ ids, line }) => {
      expect(await line(ids.main, "Browser")).toContain(
        "- Browser: unavailable. No browser is set",
      );
    });
    await withAgent({ browser: true }, async ({ harness, ids, line, meter }) => {
      expect(await line(ids.main, "Browser")).toMatch(/^- Browser: off\. .*Settings → Browser/u);
      await harness.commit(
        (tx) => writeBrowserSettings(tx, { backend: "sandbox", hoursPerMonth: 1 }),
        ctx,
      );
      expect(await line(ids.main, "Browser")).toContain("- Browser: on.");
      const now = Date.now();
      meter.bill([{ runId: "r", startedAt: now - 3_600_000, endedAt: now }]);
      const used = await line(ids.main, "Browser");
      expect(used).toMatch(/^- Browser: unavailable\. .*1 hours.*Settings → Browser/u);
      for (const id of [ids.research, ids.cobot, ids.side]) {
        expect(await line(id, "Browser")).toContain(
          "- Browser: not for this chat. Only MiPi itself can use the browser",
        );
      }
    });
  });

  it("tells a side chat and a chat from before bots that they can't use computers, plugs or the Vault", () =>
    withAgent({}, async ({ harness, ids, ask }) => {
      const check = async () => {
        const { text } = await ask(ids.side);
        for (const label of ["Computers", "Plugs", "Vault", "Browser"]) {
          expect(text, label).toContain(`- ${label}: not for this chat. Only MiPi`);
        }
        expect(text).not.toMatch(/switch (is|for)|switches are/u);
      };
      await check();
      await harness.commit(async (tx) => {
        delete (await tx.doc(ConversationMeta, ids.side)).kind;
      }, ctx);
      await check();
      // A bot has `vault_list` for the Vault.
      expect((await ask(ids.research)).text).not.toContain("- Vault:");
    }));

  it("gives the installed version, and where the owner sees it", () =>
    withAgent({}, async ({ ids, ask }) => {
      for (const id of [ids.main, ids.research, ids.cobot, ids.side]) {
        const { text } = await ask(id);
        expect(text).toContain(`MiPi version ${MIPI_VERSION}.`);
        expect(text).toContain("Settings → General, or with /version on Telegram");
      }
    }));

  it("leaves out an extension that was replaced, and refuses two with one label", () => {
    const source = (label: string) => ({ label, read: async () => undefined });
    const extension = (name: string, label: string, more: Partial<MipiExtension> = {}) =>
      ({
        name,
        tier: "optional",
        pi: defineExtension({
          name,
          tools: [
            {
              name: more.replaceable === undefined && name === "b" ? "other" : "note",
              description: "",
              parameters: { type: "object", properties: {} },
              execute: async () => ({ output: [] }),
            },
          ],
        }),
        featureStatus: source(label),
        ...more,
      }) as MipiExtension;
    const replaced = extension("old", "Notes", { replaceable: true });
    expect(() => composeMipi({ extensions: [extension("a", "Notes"), replaced] })).not.toThrow();
    expect(() =>
      composeMipi({ extensions: [extension("a", "Notes"), extension("b", "Notes")] }),
    ).toThrow('Feature status "Notes" is registered twice');
  });
});

describe("who may ask", () => {
  it("answers the owner, a reminder and work they started, and refuses the relay, also through another bot", () =>
    withAgent({}, async ({ ids, ask }) => {
      for (const from of [
        { door: "web" },
        { door: "tg" },
        { door: "sched" },
        { door: "bot", starter: "owner" },
        { door: "bot", starter: "owner-automated" },
      ] as const) {
        const { text, isError } = await ask(ids.research, from);
        expect(isError, JSON.stringify(from)).toBe(false);
        expect(text).toContain(MIPI_VERSION);
      }
      // `bot` with no starter: work the relay passed on is stored with none (MIPI-246).
      for (const door of ["relay", "bot", "unheard"]) {
        for (const id of [ids.main, ids.research]) {
          expect(await ask(id, { door }), door).toEqual({
            text: NOT_OWNERS_SETTINGS,
            isError: true,
          });
        }
      }
    }));

  it("refuses a run that answers the relay and the owner together", () =>
    withAgent({}, async ({ harness, faux, ids }) => {
      const chat = (await harness.conversation(ids.main, ctx))!;
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const results: string[] = [];
      faux.setResponses([
        async () => {
          await held;
          return fauxAssistantMessage([fauxText("First.")]);
        },
        () =>
          fauxAssistantMessage([fauxToolCall(MIPI_STATUS_TOOL_NAME, {})], {
            stopReason: "toolUse",
          }),
        ({ messages }: { messages: Message[] }) => {
          const last = messages.at(-1)!;
          if (last.role === "toolResult") results.push(JSON.stringify(last.content));
          return fauxAssistantMessage([fauxText("Done.")]);
        },
      ]);
      const send = (requestId: string) =>
        chat.submit({ type: "input", content: requestId, requestId, whenBusy: "followUp" }, ctx);
      await send("web:first");
      const queued = [await send("web:second"), await send("relay:third")];
      release();
      for (const submission of queued) await submission.wait(ctx);
      await harness.waitForIdle(ctx);
      expect(results).toHaveLength(1);
      expect(results[0]).toContain("Not looked up");
      expect(results[0]).not.toContain(MIPI_VERSION);
    }));
});

describe("what a lookup leaves alone", () => {
  it("doesn't count as reading outside content, so the same run may still make a bot", () =>
    withAgent({}, async ({ composition, ids, turn }) => {
      expect(composition.extensions.untrustedTools.has(MIPI_STATUS_TOOL_NAME)).toBe(false);
      expect(mipiStatusTool).toMatchObject({ replay: "safe" });
      expect(mipiStatusTool.approval).toBeUndefined();
      const create = (name: string): Call => [
        "create_bot",
        { name, purpose: "Garden.", profile: "default" },
      ];
      const clean = await turn(ids.main, [[MIPI_STATUS_TOOL_NAME, {}], create("Garden")]);
      expect(clean.map(({ isError }) => isError)).toEqual([false, false]);
      // For comparison: a plug list does count.
      const marked = await turn(ids.main, [["plug_list", {}], create("Trail")]);
      expect(marked[1]).toMatchObject({ isError: true });
      expect(marked[1]!.text).toContain("read outside content");
    }));

  it("keeps the prompt the same bytes when a switch changes, and shows the rule only with the tool", () =>
    withAgent({ browser: true }, async ({ harness, ids, turn, requests, runtime, group }) => {
      const system = async (id: ConversationId) => {
        await turn(id, []);
        return requests.at(-1)!.filter(({ role }) => role === "system");
      };
      for (const id of [ids.main, ids.research]) {
        runtime.store.setEnabled(false);
        const first = await system(id);
        expect(JSON.stringify(first)).toContain(JSON.stringify(STATUS_SECTION_TEXT).slice(1, -1));
        runtime.store.setEnabled(true);
        await harness.commit((tx) => writeBrowserSettings(tx, { backend: "sandbox" }), ctx);
        await harness.commit(async (tx) => {
          (await tx.doc(PlugsDoc)).plugs = [plug("Depot", [ids.kitchen])];
        }, ctx);
        expect(await system(id)).toEqual(first);
        // The bot's own switch adds the computers' tools, as before; what was sent stays as it was.
        await group(id, true);
        expect((await system(id)).slice(0, first.length)).toEqual(first);
      }
      expect(JSON.stringify(await system(ids.quiet))).not.toContain(MIPI_STATUS_TOOL_NAME);
      const render = (tools: readonly { name: string }[]) =>
        statusSection.render({ agent: { tools } } as never, {} as never);
      expect(await render([{ name: "web_fetch" }])).toBeUndefined();
      expect(await render([{ name: MIPI_STATUS_TOOL_NAME }])).toBe(STATUS_SECTION_TEXT);
    }));
});
