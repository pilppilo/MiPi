/**
 * The folder a chat works in on the owner's computers (MIPI-153 Milestone 4), and the whole `computers` group as a bot
 * gets it: choosing with `computer_use`, the only folder used without choosing, what ends or breaks a choice, the turn
 * and cobot rules, and changes behind the owner's card.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  configure,
  type ConversationId,
  defineExtension,
  Harness,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import { approvalsIn, describeApproval, resolveApproval } from "../src/agent/approvals.ts";
import { createBot, createCobot, ensureBots, switchToolGroups } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { syncProfileTools } from "../src/agent/conversations.ts";
import { readOrigins } from "../src/agent/egress-lock.ts";
import { AgentSettings } from "../src/agent/settings.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { OPTIONAL_EXTENSIONS } from "../src/extensions/optional.ts";
import {
  computersExtension,
  computersSection,
  createAllTools,
} from "../src/extensions/optional/computers/index.ts";
import type { ComputerRecord } from "../src/extensions/optional/computers/store.ts";
import {
  COMPUTER_TOOL_NAMES,
  NOT_OWNER_TURN,
  TURNED_OFF,
} from "../src/extensions/optional/computers/tools.ts";
import {
  chosen,
  ComputerWorkspace,
  findWorkspace,
  matchRoot,
} from "../src/extensions/optional/computers/workspace.ts";
import { FakeAccess } from "./helpers/fake-access.ts";
import { type FakePc, linuxPc } from "./helpers/fake-pc.ts";

const ctx = BACKGROUND_CONTEXT;
const APP = "/home/me/src/app";
const MUSIC = "/home/me/Music";
const DESK: ComputerRecord = {
  id: "0123abcd-4567-4890-abcd-ef0123456789",
  name: "Desk PC",
  roots: [APP],
  createdAt: 0,
};
const LAPTOP: ComputerRecord = {
  ...DESK,
  id: "1123abcd-4567-4890-abcd-ef0123456789",
  name: "Laptop",
};
const BOTH = { ...DESK, roots: [APP, MUSIC] };

type Call = readonly [tool: string, args: Parameters<typeof fauxToolCall>[1]];
type Result = { text: string; isError: boolean };

async function open(records: ComputerRecord[], pc: FakePc = linuxPc()) {
  pc.file(`${MUSIC}/README.md`, "# Music\n");
  const access = new FakeAccess(pc, [...records]);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const tools = createAllTools(() => access);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [
      ...BUILT_IN_EXTENSIONS,
      ...OPTIONAL_EXTENSIONS.map((extension) =>
        extension.name === computersExtension.name
          ? {
              ...computersExtension,
              pi: defineExtension({
                name: computersExtension.name,
                tools,
                sections: [computersSection],
              }),
            }
          : extension,
      ),
    ],
  });
  const harness = await Harness.open(
    new MemoryStorage(),
    { ...composition.options, onWake: () => {} },
    ctx,
  );
  const { profiles } = composition;
  await ensureBots(harness, profiles, 0);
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
  await harness.commit((tx) => switchToolGroups(tx, bot, { computers: true }, profiles), ctx);

  const graph = async () => {
    const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
    observation.detach();
    return observation.value;
  };
  const cards = async () => approvalsIn(await graph());
  const card = async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const ref = (await cards())[0];
      if (ref !== undefined) {
        return (await describeApproval(
          harness,
          ref,
          new Map(tools.map((tool) => [tool.name, tool])),
          ctx,
        ))!;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("No card");
  };
  const decide = async (decision: "approve" | "deny") => {
    const { id } = await card();
    await resolveApproval(
      harness,
      await graph(),
      id,
      { decision, decidedBy: "web:owner" },
      Date.now(),
      ctx,
    );
  };
  let sequence = 0;
  /** One turn whose one answer makes `calls`, and their results in order. */
  const turn = async (
    calls: readonly Call[],
    {
      id = bot,
      door = "web",
      whileAsked,
    }: { id?: ConversationId; door?: string; whileAsked?: () => Promise<void> } = {},
  ): Promise<Result[]> => {
    const made = calls.map(([tool, args]) => fauxToolCall(tool, args, { id: `w-${++sequence}` }));
    const results = new Map<string, Result>();
    faux.setResponses([
      () => fauxAssistantMessage(made, { stopReason: "toolUse" }),
      ({ messages }: { messages: Message[] }) => {
        for (const message of messages) {
          if (message.role !== "toolResult") continue;
          results.set(message.toolCallId, {
            text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
            isError: message.isError,
          });
        }
        return fauxAssistantMessage([fauxText("Done.")]);
      },
    ]);
    const chat = (await harness.conversation(id, ctx))!;
    const submission = await chat.submit(
      { type: "input", content: "go", requestId: `${door}:${++sequence}` },
      ctx,
    );
    await whileAsked?.();
    expect((await submission.wait(ctx)).status).toBe("done");
    return made.map((call) => results.get(call.id)!);
  };
  const run = async (
    tool: string,
    args: Parameters<typeof fauxToolCall>[1] = {},
    id?: ConversationId,
  ) => (await turn([[tool, args]], id === undefined ? {} : { id }))[0]!;
  const read = () => run("read", { path: "README.md" });
  const choice = (id = bot) => harness.commit((tx) => chosen(tx, id), ctx);
  const origins = () => harness.commit((tx) => readOrigins(tx, bot), ctx);
  const toolsOf = async (id: ConversationId) =>
    (await (await harness.conversation(id, ctx))!.agent(ctx)).tools.map(({ name }) => name);
  const chat = (await harness.conversation(bot, ctx))!;
  return {
    access,
    pc,
    harness,
    profiles,
    bot,
    cobot,
    chat,
    turn,
    run,
    read,
    choice,
    origins,
    cards,
    card,
    decide,
    toolsOf,
  };
}

type Agent = Awaited<ReturnType<typeof open>>;
const using = async (
  records: ComputerRecord[],
  work: (agent: Agent) => Promise<void>,
  pc?: FakePc,
) => {
  const agent = await open(records, pc);
  try {
    await work(agent);
  } finally {
    await agent.harness.close(ctx);
  }
};

describe("the only folder, used without choosing", () => {
  it("is used while one PC with one folder is paired, and never stored", () =>
    using([DESK], async (agent) => {
      expect((await agent.read()).text).toContain("# App");
      expect((await agent.run("computer_list")).text).toContain(
        `This chat works in ${APP} on Desk PC.`,
      );
      expect(await agent.harness.snapshot(ComputerWorkspace, agent.bot, ctx)).toEqual({});
      // A second folder: the chat has to choose.
      agent.access.records[0] = BOTH;
      const unsure = await agent.read();
      expect(unsure.isError).toBe(true);
      expect(unsure.text).toContain("no computer folder to work in. Choose one with computer_use.");
      expect(unsure.text).toContain(`${APP}, ${MUSIC}`);
      expect((await agent.run("computer_list")).text).not.toContain("This chat works in");
      // A second PC too.
      agent.access.records.splice(0, 1, DESK, LAPTOP);
      expect((await agent.read()).text).toContain("Choose one with computer_use");
      // A revoked one doesn't count, and isn't picked.
      agent.access.revoked.add(LAPTOP.id);
      expect((await agent.read()).text).toContain("# App");
      expect((await agent.run("computer_list")).text).toContain(`Laptop (${LAPTOP.id}), revoked`);
      agent.access.revoked.add(DESK.id);
      expect((await agent.read()).text).toContain(
        "No computer is paired now. The owner can pair Desk PC or Laptop again in Settings → Computers.",
      );
    }));

  it("says what is missing when no folder is allowed", () =>
    using([{ ...DESK, roots: [] }], async (agent) => {
      expect((await agent.read()).text).toContain("No folders are allowed yet");
      expect((await agent.run("computer_use")).text).toContain("no folders are allowed on Desk PC");
      expect(agent.access.sessions).toBe(0);
    }));
});

describe("computer_use", () => {
  it("sets where the chat works, without asking the PC or marking the chat", () =>
    using([BOTH, LAPTOP], async (agent) => {
      // As another spelling of it; stored as the PC's record has it.
      const used = await agent.run("computer_use", {
        computer: "desk pc",
        folder: "/home/me//Music/",
      });
      expect(used).toEqual({ text: `This chat now works in ${MUSIC} on Desk PC.`, isError: false });
      expect(await agent.choice()).toEqual({ computer: DESK.id, root: MUSIC });
      expect(agent.access.sessions).toBe(0);
      expect(await agent.origins()).toEqual([]);
      expect((await agent.read()).text).toContain("# Music");
      await agent.run("computer_use", { computer: LAPTOP.id });
      expect((await agent.read()).text).toContain("# App");
      expect(await agent.origins()).toEqual([`computer:${DESK.id}`, `computer:${LAPTOP.id}`]);
    }));

  it("refuses what it can't settle, and keeps the choice there was", () =>
    using([BOTH, LAPTOP], async (agent) => {
      await agent.run("computer_use", { computer: "Laptop" });
      agent.access.revoked.add(LAPTOP.id);
      for (const [args, why] of [
        [{ computer: "Desk PC" }, /name a folder\. Allowed on Desk PC: .*app, .*Music/],
        [{ folder: "/home/me/private" }, /isn't an allowed folder on Desk PC/],
        // Inside an allowed folder isn't one.
        [{ folder: `${APP}/docs` }, /isn't an allowed folder/],
        [{ computer: "Laptop" }, /Laptop was revoked/],
        [{ computer: "Attic" }, /no computer is called Attic/],
      ] as const) {
        const refused = await agent.run("computer_use", args);
        expect(refused.isError).toBe(true);
        expect(refused.text).toMatch(why);
      }
      expect(await agent.choice()).toEqual({ computer: LAPTOP.id, root: APP });
      agent.access.revoked.clear();
      expect((await agent.run("computer_use")).text).toMatch(/name a computer/);
    }));

  it("comes before the calls after it in the same answer", () =>
    using([BOTH], async (agent) => {
      const read: Call = ["read", { path: "README.md" }];
      const results = await agent.turn([
        ["computer_use", { folder: MUSIC }],
        read,
        ["computer_use", { folder: APP }],
        read,
      ]);
      expect(results[1]!.text).toContain("# Music");
      expect(results[3]!.text).toContain("# App");
    }));

  it("matches a Windows folder in any case and with either slash", () => {
    const roots = ["C:\\Users\\me\\Src", "/home/me/src"];
    expect(matchRoot(roots, "c:/users/ME/src/")).toBe("C:\\Users\\me\\Src");
    expect(matchRoot(roots, "/home/me/src/")).toBe("/home/me/src");
    expect(matchRoot(roots, "/home/me/SRC")).toBeUndefined();
    expect(matchRoot(roots, "C:\\Users\\me\\Src\\a")).toBeUndefined();
    expect(matchRoot(roots, "Src")).toBeUndefined();
  });
});

describe("a choice", () => {
  it("ends with a plain reset and not with a handoff, and a fork has none", () =>
    using([BOTH], async (agent) => {
      await agent.run("computer_use", { folder: MUSIC });
      await agent.chat.reset("Carry on with the music.", ctx);
      expect((await agent.read()).text).toContain("# Music");

      const newest = await agent.harness.commit(
        (tx) => tx.scanEntries({ conversationId: agent.bot, order: "descending" }, 1),
        ctx,
      );
      const fork = await agent.chat.fork(
        newest.items[0]!.id,
        { ownership: { kind: "ownerless" } },
        ctx,
      );
      expect(await agent.choice(fork.id)).toBeUndefined();

      await agent.chat.reset(undefined, ctx);
      expect((await agent.read()).text).toContain("Choose one with computer_use");
      expect(await agent.harness.snapshot(ComputerWorkspace, agent.bot, ctx)).toEqual({});
      // Chosen after a reset: that reset doesn't count against it.
      await agent.run("computer_use", { folder: MUSIC });
      expect((await agent.read()).text).toContain("# Music");
    }));

  it("is refused once it no longer holds, never swapped for the folder that is left", () =>
    using([BOTH, LAPTOP], async (agent) => {
      await agent.run("computer_use", { computer: "Desk PC", folder: MUSIC });
      agent.access.records.splice(0, 2, DESK);
      expect((await agent.read()).text).toContain(`${MUSIC} is no longer allowed on Desk PC`);
      agent.access.records[0] = BOTH;
      agent.access.revoked.add(DESK.id);
      expect((await agent.read()).text).toContain("Desk PC was revoked");
      // With no other PC, it says how that one comes back.
      agent.access.records.splice(0, 1, BOTH);
      const alone = (await agent.read()).text;
      expect(alone).toContain("The owner can pair Desk PC again in Settings → Computers.");
      expect(alone).not.toContain("pairs one");
      agent.access.records.splice(0, 1, LAPTOP);
      expect((await agent.read()).text).toContain("was removed. Choose one with computer_use.");
      expect(agent.access.sessions).toBe(0);
    }));

  it("is spelled out in plain code too", () => {
    const access = { computers: () => [DESK], paired: () => true };
    expect(findWorkspace(access, undefined)).toMatchObject({ kind: "ok", root: APP });
    expect(findWorkspace(access, { computer: DESK.id, root: MUSIC }).kind).toBe("none");
  });
});

describe("the whole group", () => {
  it.each(["relay", "sched"])("is refused on %s turns, with no session and no card", (door) =>
    using([DESK], async (agent) => {
      const calls: Call[] = [
        ["computer_use", {}],
        ["read", { path: "README.md" }],
        ["edit", { path: "README.md", edits: [{ oldText: "App", newText: "X" }] }],
        ["write", { path: "a.txt", content: "x" }],
        ["bash", { command: "ls" }],
        ["powershell", { command: "ls" }],
      ];
      for (const result of await agent.turn(calls, { door })) {
        expect(result).toEqual({ text: NOT_OWNER_TURN, isError: true });
      }
      expect(await agent.cards()).toEqual([]);
      expect(agent.access.sessions).toBe(0);
      expect(await agent.choice()).toBeUndefined();
    }),
  );

  it("stays in the list while Computers is off, and says so when called", () =>
    using([DESK], async (agent) => {
      agent.access.on = false;
      expect(await agent.toolsOf(agent.bot)).toEqual(
        expect.arrayContaining([...COMPUTER_TOOL_NAMES]),
      );
      for (const call of [
        ["computer_use", {}],
        ["bash", { command: "ls" }],
      ] as const) {
        expect((await agent.turn([call]))[0]).toEqual({ text: TURNED_OFF, isError: true });
      }
    }));

  it("changes files and runs commands after one yes, in the chosen folder", async () => {
    const pc = linuxPc();
    const ran: unknown[] = [];
    pc.run = async (json, print) => {
      ran.push(json.cwd);
      print("built\n");
      return 0;
    };
    await using(
      [BOTH],
      async (agent) => {
        await agent.run("computer_use", { folder: MUSIC });
        const results = await agent.turn(
          [
            ["write", { path: "list.txt", content: "one" }],
            ["edit", { path: "list.txt", edits: [{ oldText: "one", newText: "two" }] }],
            ["bash", { command: "make" }],
            ["powershell", { command: "make" }],
          ],
          {
            whileAsked: async () => {
              expect((await agent.card()).summary).toBe(
                "Change files and run commands on Desk PC (0123abcd)",
              );
              expect(agent.access.sessions).toBe(0);
              await agent.decide("approve");
            },
          },
        );
        expect(results.map(({ isError }) => isError)).toEqual([false, false, false, false]);
        expect(pc.text(`${MUSIC}/list.txt`)).toBe("two");
        expect(results[2]!.text).toContain("built");
        expect(ran).toEqual([MUSIC, MUSIC]);
        // The same yes covers the PC's other folder, in this chat only.
        await agent.run("computer_use", { folder: APP });
        expect((await agent.run("write", { path: "b.txt", content: "b" })).isError).toBe(false);
        expect(pc.text(`${APP}/b.txt`)).toBe("b");
        // A reset ends the yes and the choice.
        await agent.chat.reset(undefined, ctx);
        await agent.run("computer_use", { folder: APP });
        const [denied] = await agent.turn([["write", { path: "c.txt", content: "c" }]], {
          whileAsked: () => agent.decide("deny"),
        });
        expect(denied!.text).toContain("Denied by the owner");
        expect(pc.text(`${APP}/c.txt`)).toBeUndefined();
      },
      pc,
    );
  });

  it("is a cobot's too, on the owner's turns, with a choice and a yes of its own", () =>
    using([BOTH], async (agent) => {
      await agent.run("computer_use", { folder: APP });
      expect(await agent.choice(agent.cobot)).toBeUndefined();
      expect((await agent.run("computer_use", { folder: MUSIC }, agent.cobot)).isError).toBe(false);
      const [written] = await agent.turn([["write", { path: "a.txt", content: "a" }]], {
        id: agent.cobot,
        whileAsked: () => agent.decide("approve"),
      });
      expect(written!.isError).toBe(false);
      expect(agent.pc.text(`${MUSIC}/a.txt`)).toBe("a");
      expect([...agent.access.grants.values()].map(({ conversationId }) => conversationId)).toEqual(
        [agent.cobot],
      );
    }));

  it("reaches a bot that had the switch on before these tools, at the next start", () =>
    using([DESK], async (agent) => {
      const older = agent.profiles
        .toolsFor("default", "bot", ["computers"])
        .filter(({ name }) => name !== "computer_use" && !["read", "bash"].includes(name));
      await agent.harness.commit(async (tx) => {
        await configure(tx, agent.bot, { tools: older });
        (await tx.doc(AgentSettings)).profileTools = "an older build's";
      }, ctx);
      expect(await syncProfileTools(agent.harness, agent.profiles)).toEqual([agent.bot]);
      expect(await agent.toolsOf(agent.bot)).toEqual(
        expect.arrayContaining([...COMPUTER_TOOL_NAMES]),
      );
    }));
});
