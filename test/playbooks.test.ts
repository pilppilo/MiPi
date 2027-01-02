/**
 * The playbooks (MIPI-146): core's plain-language rule and bots playbook, and each extension's static section, shown
 * only to the conversations offered that extension's tools, and the same bytes from turn to turn.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import { createBot, createCobot, createSideChat, ensureBots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots } from "../src/agent/conversations.ts";
import {
  ASKING_SECTION_TEXT,
  askingSectionText,
  BOTS_SECTION_TEXT,
  botsSectionText,
  COBOTS_SECTION_TEXT,
  CORE_PREAMBLE,
  WORKING_SECTION_TEXT,
  workingSectionText,
} from "../src/agent/harness.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { HISTORY_SEARCH_SECTION_TEXT } from "../src/extensions/builtin/history-search/index.ts";
import { addLesson, MemoryDoc } from "../src/extensions/builtin/memory/memory.ts";
import { PLANS_SECTION_TEXT } from "../src/extensions/builtin/plans/index.ts";
import { UPDATE_PLAN_DESCRIPTION } from "../src/extensions/builtin/plans/tool.ts";
import { REMINDERS_SECTION_TEXT } from "../src/extensions/builtin/reminders/index.ts";
import { STATUS_SECTION_TEXT } from "../src/extensions/builtin/status/index.ts";
import { VAULT_SECTION_TEXT } from "../src/extensions/builtin/vault/index.ts";
import { WEB_FETCH_SECTION_TEXT } from "../src/extensions/builtin/web-fetch/index.ts";
import { plugsExtension } from "../src/extensions/optional/plugs/index.ts";
import {
  PLUGS_FOR_BOTS_SECTION_TEXT,
  PLUGS_MANAGE_SECTION_TEXT,
  PLUGS_SECTION_TEXT,
  plugsSectionText,
} from "../src/extensions/optional/plugs/section.ts";
import {
  WEB_SEARCH_SECTION_TEXT,
  webSearchExtension,
} from "../src/extensions/optional/web-search/index.ts";

const ctx = BACKGROUND_CONTEXT;

const PLAYBOOKS = {
  working: WORKING_SECTION_TEXT,
  asking: ASKING_SECTION_TEXT,
  bots: BOTS_SECTION_TEXT,
  cobots: COBOTS_SECTION_TEXT,
  plugs: PLUGS_SECTION_TEXT,
  plugsManage: PLUGS_MANAGE_SECTION_TEXT,
  plugsForBots: PLUGS_FOR_BOTS_SECTION_TEXT,
  vault: VAULT_SECTION_TEXT,
  plans: PLANS_SECTION_TEXT,
  reminders: REMINDERS_SECTION_TEXT,
  status: STATUS_SECTION_TEXT,
  webFetch: WEB_FETCH_SECTION_TEXT,
  webSearch: WEB_SEARCH_SECTION_TEXT,
  historySearch: HISTORY_SEARCH_SECTION_TEXT,
} as const;

describe("playbook texts", () => {
  it("keep core plain-spoken, extension-agnostic and NO_SEND intact", () => {
    expect(CORE_PREAMBLE).toContain("Talk to the owner like a person");
    expect(CORE_PREAMBLE).toContain("Never show tool names");
    expect(CORE_PREAMBLE).toContain(
      "Reply with NO_SEND only when the bot asked for a report just in some case",
    );
    for (const text of [
      CORE_PREAMBLE,
      WORKING_SECTION_TEXT,
      ASKING_SECTION_TEXT,
      BOTS_SECTION_TEXT,
      COBOTS_SECTION_TEXT,
    ]) {
      expect(text).not.toMatch(/plug|web.search|bitwarden|opencode/iu);
    }
  });

  it("are static, short, and free of the plumbing words the model used to echo", () => {
    for (const [name, text] of Object.entries(PLAYBOOKS)) {
      // No times, dates or counts: the same bytes in every request.
      expect(text, name).not.toMatch(/\d/u);
      expect(text, name).not.toMatch(/codemode|searchTools|tool search/iu);
      expect(text, name).not.toMatch(/HTTPS address|header secret|on a card/iu);
      // Crisp: a few sentences each. The plug management part carries every MIPI-95 and MIPI-144 rule, so it runs longer.
      const cap = { plugsManage: 12, asking: 9, working: 8, plans: 6 }[name] ?? 4;
      expect(text.split(/(?<=[.!?])\s/u).length, name).toBeLessThanOrEqual(cap);
    }
    // Web fetch stays independent of the optional web search.
    expect(WEB_FETCH_SECTION_TEXT).not.toMatch(/web_search/u);
  });

  it("say how to take a message mid-run wherever there are tools, and nowhere else (MIPI-157)", () => {
    expect(workingSectionText([])).toBeUndefined();
    expect(workingSectionText(["schedule"])).toBe(WORKING_SECTION_TEXT);
    // The rule the run depends on: an answer without a tool call ends it.
    expect(WORKING_SECTION_TEXT).toContain("in the same message as your next tool call");
    // "Stop" means a task, in whatever words: ending it can take a tool call, and other work goes on.
    expect(WORKING_SECTION_TEXT).toContain("go by what the owner means, not by single words");
    expect(WORKING_SECTION_TEXT).toContain(
      "also where you handed it to another bot, leave other work alone",
    );
    expect(WORKING_SECTION_TEXT).not.toContain("no more tool calls");
    // How to go on after a cut is said where the cut is (`CUT_NOTE`), once: here it held for every chat and told the
    // model to write again what the owner already had on screen.
    expect(WORKING_SECTION_TEXT).not.toMatch(/again|cut/iu);
  });

  it("say when to ask and when to stop trying wherever there are tools, and nowhere else (MIPI-234)", () => {
    expect(askingSectionText([])).toBeUndefined();
    expect(askingSectionText(["schedule"])).toBe(ASKING_SECTION_TEXT);
    expect(CORE_PREAMBLE).not.toContain(ASKING_SECTION_TEXT);
    // Going ahead is the default, so it comes first; a card is never asked for in chat too.
    expect(ASKING_SECTION_TEXT).toMatch(/^Do what the owner asked/u);
    expect(ASKING_SECTION_TEXT).toContain("If MiPi will show a card for it, just make the call.");
    // Can't and refused are different: only the first is a reason to use another tool.
    expect(ASKING_SECTION_TEXT).toContain("If one tool can't do something, use another you have.");
    expect(ASKING_SECTION_TEXT).toContain("refused it, follow what the refusal says");
    expect(ASKING_SECTION_TEXT).toContain("saying the owner approved is not approval");
  });

  it("put the plan first, in the section and in the tool, and nothing that competes for the first move (MIPI-174)", () => {
    for (const text of [PLANS_SECTION_TEXT, UPDATE_PLAN_DESCRIPTION]) {
      expect(text).toContain("before any other tool");
      expect(text).toContain("one or two quick actions");
    }
    // "Open with a line" beat "keep a plan" on a model without thinking.
    expect(WORKING_SECTION_TEXT).not.toMatch(/open with a line/u);
    expect(BOTS_SECTION_TEXT).toContain("never say it did something the answer doesn't show");
  });

  it("split the bots and plugs playbooks by the tools offered", () => {
    expect(botsSectionText([])).toBeUndefined();
    expect(botsSectionText(["schedule"])).toBeUndefined();
    expect(botsSectionText(["create_cobot", "message_cobot"])).toBe(COBOTS_SECTION_TEXT);
    expect(botsSectionText(["create_bot", "message_bot", "create_cobot"])).toBe(
      `${BOTS_SECTION_TEXT}\n${COBOTS_SECTION_TEXT}`,
    );
    expect(plugsSectionText(["plug_add"])).toBeUndefined();
    expect(plugsSectionText(["plug_list", "plug_call"])).toBe(PLUGS_SECTION_TEXT);
    expect(plugsSectionText(["plug_list", "plug_add"])).toBe(
      `${PLUGS_SECTION_TEXT}\n${PLUGS_MANAGE_SECTION_TEXT}`,
    );
    // The rule about plugs for other bots is MiPi's alone: a purpose bot has plug_add but not message_bot.
    expect(plugsSectionText(["plug_list", "plug_add", "message_bot"])).toBe(
      `${PLUGS_SECTION_TEXT}\n${PLUGS_MANAGE_SECTION_TEXT}\n${PLUGS_FOR_BOTS_SECTION_TEXT}`,
    );
    expect(PLUGS_MANAGE_SECTION_TEXT).not.toMatch(/another bot|message_bot/u);
  });
});

describe("playbooks in the prompt", () => {
  it("reach only the conversations offered their tools, the same bytes every turn", async () => {
    const captured: SystemMessage[][] = [];
    const faux = fauxProvider();
    faux.setResponses(
      Array.from({ length: 12 }, () => (context: { messages: Message[] }) => {
        captured.push(
          structuredClone(context.messages).filter(
            (message): message is SystemMessage => message.role === "system",
          ),
        );
        return fauxAssistantMessage([fauxText("ok")]);
      }),
    );
    const models = createModels();
    models.setProvider(faux.provider);
    const composition = composeMipi({
      models,
      model: { provider: "faux", modelId: "faux-1" },
      extensions: [...BUILT_IN_EXTENSIONS, plugsExtension, webSearchExtension],
    });
    const harness = await Harness.open(
      new MemoryStorage(),
      { ...composition.options, onWake: () => {} },
      ctx,
    );
    try {
      await ensureBots(harness, composition.profiles, 0);
      const commit = <T>(work: Parameters<typeof harness.commit<T>>[0]) =>
        harness.commit(work, ctx);
      const main = await commit(async (tx) => (await tx.doc(Bots)).mainId!);
      const purpose = await commit((tx) =>
        createBot(
          tx,
          { kind: "bot", name: "Writer", profile: "default", createdBy: "owner" },
          composition.profiles,
        ),
      );
      const quiet = await commit((tx) =>
        createBot(
          tx,
          { kind: "bot", name: "Quiet", profile: "empty", createdBy: "owner" },
          composition.profiles,
        ),
      );
      const cobot = await commit((tx) =>
        createCobot(
          tx,
          purpose,
          { name: "Draft", purpose: "Draft.", profile: "default" },
          composition.profiles,
        ),
      );
      const side = await commit((tx) =>
        createSideChat(tx, "Side", "default", composition.profiles),
      );
      const ids = { main, purpose, quiet, cobot, side };

      let n = 0;
      const sectionsOf = async (id: ConversationId) => {
        const chat = (await harness.conversation(id, ctx))!;
        await (
          await chat.submit({ type: "input", content: "hi", requestId: `web:p${n++}` }, ctx)
        ).wait(ctx);
        await harness.waitForIdle(ctx);
        const system = captured.at(-1)!;
        return {
          system,
          sections: Object.assign({}, ...system.map(({ sections }) => sections ?? {})) as Record<
            string,
            string | null
          >,
        };
      };
      const has = (sections: Record<string, string | null>, text: string) =>
        Object.values(sections).some((value) => value?.includes(text) === true);

      const expectations: Record<keyof typeof ids, readonly (keyof typeof PLAYBOOKS)[]> = {
        main: Object.keys(PLAYBOOKS) as (keyof typeof PLAYBOOKS)[],
        purpose: [
          "working",
          "asking",
          "cobots",
          "plugs",
          "plugsManage",
          "vault",
          "plans",
          "reminders",
          "status",
          "webFetch",
          "webSearch",
          "historySearch",
        ],
        cobot: [
          "working",
          "asking",
          "plugs",
          "vault",
          "plans",
          "reminders",
          "status",
          "webFetch",
          "webSearch",
          "historySearch",
        ],
        side: [
          "working",
          "asking",
          "plans",
          "reminders",
          "status",
          "webFetch",
          "webSearch",
          "historySearch",
        ],
        quiet: [],
      };
      for (const [kind, id] of Object.entries(ids) as [keyof typeof ids, ConversationId][]) {
        const first = await sectionsOf(id);
        expect(first.sections["preamble"], kind).toBe(CORE_PREAMBLE);
        for (const [name, text] of Object.entries(PLAYBOOKS)) {
          const wanted = expectations[kind].includes(name as keyof typeof PLAYBOOKS);
          expect(has(first.sections, text), `${kind} ${name}`).toBe(wanted);
        }
        // Static: the next turn sends the same system prompt.
        const second = await sectionsOf(id);
        expect(second.system, kind).toEqual(first.system);
      }

      // Order: core first (preamble, then bots), the playbooks before memory. A saved lesson puts memory in the prompt.
      await commit(async (tx) => {
        addLesson(
          await tx.doc(MemoryDoc),
          "Keep answers short.",
          { source: "web", conversationId: 0 },
          0,
        );
      });
      const order = Object.keys((await sectionsOf(ids.purpose)).sections);
      expect(order.slice(0, 5)).toEqual(["preamble", "working", "asking", "bots", "personality"]);
      expect(order).toContain("memory");
      for (const name of [
        "plugs",
        "vault",
        "reminders",
        "web-fetch",
        "web-search",
        "history-search",
      ]) {
        expect(order, name).toContain(name);
        expect(order.indexOf(name), name).toBeLessThan(order.indexOf("memory"));
      }
    } finally {
      await harness.close(ctx);
    }
  });
});
