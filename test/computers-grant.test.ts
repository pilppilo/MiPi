/**
 * The owner's yes to changing files and running commands on a PC (MIPI-153 Milestone 4): one card for 15 minutes or an
 * hour, for one chat and one PC, over the wrapped tools on a real harness. What ends it: the time, a Stop, an archive, a
 * reset, the switch and a revoke. A fork has none.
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
import { computerReason } from "../src/client/computer-reason.ts";
import { answerFromWeb, approvalsIn, describeApproval } from "../src/agent/approvals.ts";
import { archiveBot, restoreBot } from "../src/agent/archive.ts";
import { createBot, ensureBots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { haltedSince, type HaltMark, haltMark, noteHalt } from "../src/agent/halts.ts";
import { Origins } from "../src/agent/origin.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { RunControl } from "../src/agent/run-control.ts";
import { webDoor } from "../src/doors/web/index.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { createPcTools, type WorkspaceOf } from "../src/extensions/optional/computers/pi-tools.ts";
import type { SessionGrant } from "../src/extensions/optional/computers/store.ts";
import { FakeAudit } from "./helpers/fake-access.ts";
import { type FakePc, linuxPc } from "./helpers/fake-pc.ts";

const ctx = BACKGROUND_CONTEXT;
const MINUTE = 60_000;
const ROOT = "/home/me/src/app";
const DESK = { id: "0123abcd-4567-4890-abcd-ef0123456789", name: "Desk PC", roots: [ROOT] };
const LAPTOP = { ...DESK, id: "1123abcd-4567-4890-abcd-ef0123456789", name: "Laptop" };

type Call = readonly [tool: string, args: Parameters<typeof fauxToolCall>[1]];

async function open(pc: FakePc = linuxPc()) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const clock = { now: Date.UTC(2026, 11, 18, 12) };
  const state = { on: true, paired: true, ownerTurn: true, computer: DESK };
  const held = new Map<string, SessionGrant>();
  const keyOf = (conversationId: number, computer: string) => `${conversationId} ${computer}`;
  const audit = new FakeAudit();
  const workspaceOf: WorkspaceOf = async () =>
    state.ownerTurn
      ? {
          kind: "ok",
          workspace: {
            computer: state.computer,
            root: ROOT,
            access: {
              record: (event) => audit.record(event),
              settle: (id, outcome) => audit.settle(id, outcome),
              enabled: () => state.on,
              paired: () => state.paired,
              sessionGrant: (conversationId, computer, now) => {
                const grant = held.get(keyOf(conversationId, computer));
                return grant !== undefined && grant.expiresAt > now ? grant : undefined;
              },
              putSessionGrant: (grant) =>
                void held.set(keyOf(grant.conversationId, grant.computer), grant),
              withSession: async (_id, work) => work(pc),
            },
          },
        }
      : { kind: "refused", result: { output: [{ type: "text", text: "Not an owner turn" }] } };
  const tools = createPcTools(workspaceOf, () => audit);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [
      ...BUILT_IN_EXTENSIONS,
      {
        name: "pc-test",
        tier: "optional",
        pi: defineExtension({ name: "pc-test", tools }),
        untrustedTools: ["read"],
      },
    ],
  });
  const harness = await Harness.open(
    new MemoryStorage(),
    { ...composition.options, now: () => clock.now, onWake: () => {} },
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
  await harness.commit((tx) => configure(tx, bot, { tools }), ctx);
  const graph = async () => {
    const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
    observation.detach();
    return observation.value;
  };
  const waiting = async () => approvalsIn(await graph());
  const card = async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const ref = (await waiting())[0];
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
  /** The owner's answer, as the web sends it. */
  const answer = async (decision: "approve" | "deny", choice?: string, note?: string) => {
    const asked = await card();
    const current = await graph();
    return answerFromWeb({
      approvals: {
        pending: approvalsIn(current),
        list: [asked],
        settled: async () => {},
        answered: () => {},
      },
      harness,
      graph: () => current,
      archived: async () => undefined,
      arm: async () => {},
      releaseTakeover: async () => {},
      approvalId: asked.id,
      decision,
      ...(choice === undefined ? {} : { choice }),
      ...(note === undefined ? {} : { note }),
      now: clock.now,
      context: ctx,
    });
  };
  let sequence = 0;
  /** One turn that makes `calls` in one answer; `results` fills once the model gets them. */
  const turn = async (calls: readonly Call[], id: ConversationId = bot) => {
    const made = calls.map(([tool, args]) => fauxToolCall(tool, args, { id: `g-${++sequence}` }));
    const results: string[] = [];
    faux.setResponses([
      () => fauxAssistantMessage(made, { stopReason: "toolUse" }),
      ({ messages }: { messages: Message[] }) => {
        for (const message of messages) {
          if (message.role !== "toolResult" || !made.some(({ id }) => id === message.toolCallId))
            continue;
          results.push(
            message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
          );
        }
        return fauxAssistantMessage([fauxText("Done.")]);
      },
    ]);
    const chat = (await harness.conversation(id, ctx))!;
    const submission = await chat.submit(
      { type: "input", content: "go", requestId: `web:${++sequence}` },
      ctx,
    );
    return {
      results,
      done: async () => {
        expect((await submission.wait(ctx)).status).toBe("done");
        return results;
      },
    };
  };
  /** A turn that must run with no card. */
  const runs = async (call: Call, id?: ConversationId) =>
    (await (await turn([call], id)).done())[0]!;
  /** A turn that must ask; the card is then denied. */
  const asks = async (call: Call, id?: ConversationId) => {
    const asked = await turn([call], id);
    await answer("deny");
    expect((await asked.done())[0]).toContain("Denied by the owner");
  };
  const allow = async (choice?: string) => {
    const asked = await turn([WRITE]);
    expect((await answer("approve", choice)).kind).toBe("answered");
    expect((await asked.done())[0]).toContain("Successfully wrote");
  };
  return {
    pc,
    tools,
    harness,
    profiles,
    bot,
    clock,
    state,
    held,
    card,
    answer,
    turn,
    runs,
    asks,
    allow,
    waiting,
    audit,
  };
}

const WRITE: Call = ["write", { path: "a.txt", content: "new" }];
const BASH: Call = ["bash", { command: "ls" }];

describe("the owner's time-limited yes (MIPI-153 Milestone 4)", () => {
  it("asks on a card that names the PC, its folders and the risk, and touches nothing before the yes", async () => {
    const agent = await open();
    try {
      const asked = await agent.turn([["bash", { command: "rm -rf build" }]]);
      const card = await agent.card();
      expect(card.summary).toBe("Change files and run commands on Desk PC (0123abcd)");
      expect(card.reasonCode).toBe("no-grant");
      expect(card.reason).toContain(`Folders: ${ROOT}.`);
      // The web's card gives the folders a row and warns with the rest (MIPI-228): it must still read this text.
      const { folders, risk } = computerReason(card.reason);
      expect(folders).toBe(ROOT);
      expect(risk).toMatch(/^This chat won't ask again .*full permissions/s);
      expect(card.reason).toContain("full permissions");
      expect(card.reason).toContain("MiPi can't see what they send");
      expect(card.choice?.options.map(({ id }) => id)).toEqual(["15m", "1h"]);
      // It approves a stretch of time, not this command.
      expect(card.arguments).toEqual({});
      expect(agent.pc.ops).toEqual([]);
      await agent.answer("deny");
      expect((await asked.done())[0]).toContain("Denied by the owner");
      expect(agent.pc.ops).toEqual([]);
      expect(agent.held.size).toBe(0);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it.each([
    [undefined, 15],
    ["15m", 15],
    ["1h", 60],
  ])(
    "lasts as long as was picked (%s), from the answer, and then asks again",
    async (choice, minutes) => {
      const agent = await open();
      try {
        await agent.allow(choice);
        agent.clock.now += minutes * MINUTE - 1;
        expect(await agent.runs(WRITE)).toContain("Successfully wrote");
        expect(await agent.runs(BASH)).toBe("(no output)");
        agent.clock.now += 1;
        await agent.asks(BASH);
      } finally {
        await agent.harness.close(ctx);
      }
    },
  );

  it("refuses an option the card didn't offer", async () => {
    const agent = await open();
    try {
      const asked = await agent.turn([WRITE]);
      expect(await agent.answer("approve", "24h")).toMatchObject({ kind: "refused" });
      expect(await agent.waiting()).toHaveLength(1);
      await agent.answer("deny");
      await asked.done();
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("asks once for several changes in one answer, and never for a read", async () => {
    const agent = await open();
    try {
      const asked = await agent.turn([WRITE, ["write", { path: "b.txt", content: "b" }], BASH]);
      await agent.card();
      expect(await agent.waiting()).toHaveLength(1);
      await agent.answer("approve");
      const results = await asked.done();
      expect(results).toHaveLength(3);
      expect(results.join("\n")).not.toMatch(/Not done|Denied/);
      expect(agent.pc.text(`${ROOT}/b.txt`)).toBe("b");
      agent.held.clear();
      expect(await agent.runs(["read", { path: "README.md" }])).toContain("# App");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("covers one chat on one PC: not a fork, another chat or another PC", async () => {
    const agent = await open();
    try {
      await agent.allow("1h");
      const chat = (await agent.harness.conversation(agent.bot, ctx))!;
      const entries = await agent.harness.commit(
        (tx) => tx.scanEntries({ conversationId: agent.bot, order: "descending" }, 1),
        ctx,
      );
      const fork = await chat.fork(entries.items[0]!.id, { ownership: { kind: "ownerless" } }, ctx);
      await agent.asks(WRITE, fork.id);
      agent.state.computer = LAPTOP;
      await agent.asks(WRITE);
      agent.state.computer = DESK;
      expect(await agent.runs(WRITE)).toContain("Successfully wrote");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it.each([
    [
      "a Stop",
      async ({ harness, bot }: Awaited<ReturnType<typeof open>>) => {
        const control = new RunControl({
          harness,
          queue: new KeyedSerialQueue(),
          origins: new Origins(webDoor.origins ?? []),
          arm: async () => {},
        });
        await control.stop((await harness.conversation(bot, ctx))!, "stop-1");
      },
    ],
    [
      "a reset",
      async ({ harness, bot }: Awaited<ReturnType<typeof open>>) =>
        void (await (await harness.conversation(bot, ctx))!.reset(undefined, ctx)),
    ],
    [
      "an archive, also once restored",
      async ({ harness, bot, profiles }: Awaited<ReturnType<typeof open>>) => {
        await harness.commit((tx) => archiveBot(tx, bot, 1), ctx);
        await harness.commit((tx) => restoreBot(tx, bot, profiles), ctx);
      },
    ],
  ])("ends with %s", async (_what, end) => {
    const agent = await open();
    try {
      await agent.allow("1h");
      expect(await agent.runs(WRITE)).toContain("Successfully wrote");
      await end(agent);
      // Restoring gives a bot its profile's tools back, and this one has no computers switch.
      await agent.harness.commit(
        async (tx) => configure(tx, agent.bot, { tools: agent.tools }),
        ctx,
      );
      await agent.asks(WRITE);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("reports a no with its note, whatever else changed while the card waited", async () => {
    for (const change of [
      { on: false },
      { paired: false },
      { computer: LAPTOP },
      { ownerTurn: false },
    ]) {
      const agent = await open();
      try {
        const asked = await agent.turn([WRITE]);
        await agent.card();
        Object.assign(agent.state, change);
        await agent.answer("deny", undefined, "use the other branch");
        expect((await asked.done())[0], JSON.stringify(change)).toContain(
          "Denied by the owner. Their note: use the other branch",
        );
      } finally {
        await agent.harness.close(ctx);
      }
    }
  });

  it("says so on the card when the chat read outside content", async () => {
    const agent = await open();
    try {
      const before = await agent.turn([WRITE]);
      expect((await agent.card()).reason).toMatch(/^Folders: /);
      await agent.answer("deny");
      await before.done();
      await agent.runs(["read", { path: "README.md" }]);
      const after = await agent.turn([WRITE]);
      expect((await agent.card()).reason).toMatch(/^This chat read outside content, .* Folders: /);
      await agent.answer("deny");
      await after.done();
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("gives nothing when the chat was halted while the card waited", async () => {
    const agent = await open();
    try {
      const asked = await agent.turn([WRITE]);
      await agent.card();
      // A real Stop also ends the waiting call; this is the moment before it does.
      await agent.harness.commit((tx) => noteHalt(tx, agent.bot), ctx);
      await agent.answer("approve", "1h");
      expect((await asked.done())[0]).toContain("stopped or reset while the card waited");
      expect(agent.held.size).toBe(0);
      expect(agent.pc.ops).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("reads each entry for a reset once, and a later mark hides none from an earlier one", async () => {
    const agent = await open();
    try {
      const chat = (await agent.harness.conversation(agent.bot, ctx))!;
      const mark = () => agent.harness.commit((tx) => haltMark(tx, agent.bot), ctx);
      const halted = (at: HaltMark) =>
        agent.harness.commit((tx) => haltedSince(tx, agent.bot, at), ctx);
      const first = await mark();
      await agent.runs(["read", { path: "README.md" }]);
      expect(await halted(first)).toBe(false);
      // Nothing new: only the query that finds that out.
      const pages = await agent.harness.commit(async (tx) => {
        let calls = 0;
        const counted = new Proxy(tx, {
          get: (target, name) => {
            const value = Reflect.get(target, name) as unknown;
            if (typeof value !== "function") return value;
            return (...args: unknown[]) => {
              if (name === "scanEntries") calls++;
              return value.apply(target, args) as unknown;
            };
          },
        });
        expect(await haltedSince(counted, agent.bot, first)).toBe(false);
        return calls;
      }, ctx);
      expect(pages).toBe(1);

      await chat.reset(undefined, ctx);
      const second = await mark();
      expect(await halted(first)).toBe(true);
      expect(await halted(second)).toBe(false);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("gives nothing when what the card asked about changed while it waited", async () => {
    for (const [change, why] of [
      [(agent) => void (agent.state.on = false), /turned off while the card waited/],
      [(agent) => void (agent.state.paired = false), /revoked or removed/],
      [(agent) => void (agent.state.computer = LAPTOP), /computer changed/],
      // Someone else joined the turn meanwhile.
      [(agent) => void (agent.state.ownerTurn = false), /Not an owner turn/],
    ] as [(agent: Awaited<ReturnType<typeof open>>) => void, RegExp][]) {
      const agent = await open();
      try {
        const asked = await agent.turn([WRITE]);
        await agent.card();
        change(agent);
        await agent.answer("approve", "1h");
        expect((await asked.done())[0]).toMatch(why);
        expect(agent.held.size).toBe(0);
        expect(agent.pc.ops).toEqual([]);
      } finally {
        await agent.harness.close(ctx);
      }
    }
  });
});
