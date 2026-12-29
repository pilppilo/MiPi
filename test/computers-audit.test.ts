/**
 * The computers' activity list (MIPI-153 Milestone 5): the tools on a real harness, through the running gateway as they
 * reach it in the agent, writing to the real table, over a fake PC. What each call and card leaves there, that nothing is
 * listed twice, and that no file content or command output ever is. `computers.test.ts` has the relay's and Settings'
 * own rows, paging and the export.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it, vi } from "vitest";
import { approvalsIn, DEFAULT_APPROVAL_TTL_MS, resolveApproval } from "../src/agent/approvals.ts";
import { BotWorkStarters } from "../src/agent/bot-hops.ts";
import { createBot, createCobot, ensureBots, switchToolGroups } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { NOOP_DIAG } from "../src/agent/diag.ts";
import { noteHalt } from "../src/agent/halts.ts";
import { Origins } from "../src/agent/origin.ts";
import {
  auditLine,
  MAX_AUDIT_ROWS,
  MAX_AUDIT_SUMMARY,
  rootsChange,
} from "../src/extensions/optional/computers/audit.ts";
import {
  ComputerOffline,
  ComputersOff,
  ComputersRuntime,
} from "../src/extensions/optional/computers/relay.ts";
import {
  PiEnvError,
  type PiEnvSession,
  SessionLost,
} from "../src/extensions/optional/computers/session.ts";
import { AUDIT_TABLE, ComputerStore } from "../src/extensions/optional/computers/store.ts";
import { FakePc, linuxPc } from "./helpers/fake-pc.ts";

const ctx = BACKGROUND_CONTEXT;
const APP = "/home/me/src/app";
const DESK = "0123abcd-4567-4890-abcd-ef0123456789";
const NOW = Date.UTC(2026, 11, 24, 12);
let owners = 0;

type Args = Parameters<typeof fauxToolCall>[1];

/** The runtime the agent opens, whose sessions are a fake PC's. */
class TestRuntime extends ComputersRuntime {
  pc: FakePc = linuxPc();
  /** Thrown instead of opening a session. */
  down: Error | undefined;

  override async withSession<T>(
    _id: string,
    work: (session: PiEnvSession) => Promise<T>,
  ): Promise<T> {
    if (!this.enabled()) throw new ComputersOff();
    if (this.down !== undefined) throw this.down;
    return work(this.pc as unknown as PiEnvSession);
  }
}

async function open(sql: SqlStorage) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const clock = { now: NOW };
  let harness: Harness | undefined;
  const runtime = new TestRuntime({
    sql,
    readEnv: () => undefined,
    diag: NOOP_DIAG,
    get harness() {
      return harness!;
    },
    accept: () => {},
    sockets: () => [],
    tags: () => [],
    autoResponseAt: () => undefined,
  });
  const { store } = runtime;
  // As the lane is once a PC was paired, with no rows of that in the way.
  store.setEnabled(true);
  store.putComputer(DESK, "Desk PC", 0);
  store.setRoots(DESK, [APP]);
  store.putGrant(DESK, "grant", "hash", Date.now());
  const { options, profiles } = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    gateway: (owner) => (owner === "computers" ? runtime : undefined),
  });
  harness = await Harness.open(
    new MemoryStorage(),
    { ...options, now: () => clock.now, onWake: () => {} },
    ctx,
  );
  const opened = harness;
  await ensureBots(opened, profiles, 0);
  const bot = await opened.commit(
    (tx) =>
      createBot(
        tx,
        { kind: "bot", name: "Builder", purpose: "Build.", profile: "default", createdBy: "owner" },
        profiles,
      ),
    ctx,
  );
  const cobot = await opened.commit(
    (tx) =>
      createCobot(tx, bot, { name: "Helper", purpose: "Help.", profile: "default" }, profiles),
    ctx,
  );
  await opened.commit((tx) => switchToolGroups(tx, bot, { computers: true }, profiles), ctx);

  const graph = async () => {
    const observation = await opened.observeTaskGraph({ advance() {}, end() {} }, ctx);
    observation.detach();
    return observation.value;
  };
  const asked = async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const [ref] = approvalsIn(await graph());
      if (ref !== undefined) return ref;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("No card");
  };
  const decide = async (decision: "approve" | "deny", choice?: string) => {
    const { id } = await asked();
    await resolveApproval(
      opened,
      await graph(),
      id,
      { decision, ...(choice === undefined ? {} : { choice }), decidedBy: "web:owner" },
      clock.now,
      ctx,
    );
  };
  let sequence = 0;
  /** Whether the last call's result was an error, as the model got it. */
  let failed: boolean | undefined;
  const start = async (
    calls: readonly (readonly [tool: string, args: Args])[],
    { id = bot, door = "web" }: { id?: ConversationId; door?: string } = {},
  ) => {
    const made = calls.map(([tool, args]) => fauxToolCall(tool, args, { id: `a-${++sequence}` }));
    faux.setResponses([
      () => fauxAssistantMessage(made, { stopReason: "toolUse" }),
      ({ messages }: { messages: Message[] }) => {
        const result = messages.findLast((message) => message.role === "toolResult");
        failed = result?.isError;
        return fauxAssistantMessage([fauxText("Done.")]);
      },
    ]);
    const chat = (await opened.conversation(id, ctx))!;
    // `bot-web` and `bot-sched`: work one of the owner's bots passed on, by who started it (MIPI-246).
    const [prefix, starter] = door.split("-");
    const requestId = `${prefix}:${++sequence}`;
    const submitted = await opened.commit(async (tx) => {
      const admitted = await chat.admit(tx, { type: "input", content: "go", requestId });
      if (starter !== undefined) {
        (await tx.doc(BotWorkStarters))[admitted] = starter === "web" ? "owner" : "owner-automated";
      }
      return admitted;
    }, ctx);
    return (await opened.submission(submitted, ctx))!;
  };
  /** One turn that makes one call, and whether it failed; `whileAsked` runs while its card waits. */
  const call = async (
    tool: string,
    args: Args,
    where: { id?: ConversationId; door?: string; whileAsked?: () => Promise<void> } = {},
  ) => {
    const submission = await start([[tool, args]], where);
    await where.whileAsked?.();
    expect((await submission.wait(ctx)).status).toBe("done");
    return failed;
  };
  /** The rows since the last look, oldest first: `kind outcome summary`. */
  let seen = 0;
  const rows = () => store.audit({ limit: MAX_AUDIT_ROWS }).rows.filter(({ id }) => id > seen);
  const news = () => {
    const found = rows().reverse();
    seen = found.at(-1)?.id ?? seen;
    return found.map(({ kind, outcome, summary }) => `${kind} ${outcome} ${summary}`);
  };
  const allow = async () => {
    await call("write", { path: "a.txt", content: "a" }, { whileAsked: () => decide("approve") });
    news();
  };
  return {
    runtime,
    store,
    harness: opened,
    clock,
    bot,
    cobot,
    asked,
    decide,
    start,
    call,
    rows,
    news,
    allow,
  };
}

type Agent = Awaited<ReturnType<typeof open>>;
const using = (work: (agent: Agent, sql: SqlStorage) => Promise<void>) =>
  runInDurableObject(
    env.AGENT.getByName(`pc-audit-${++owners}-${Date.now()}`),
    async (_instance, state) => {
      const agent = await open(state.storage.sql);
      try {
        await work(agent, state.storage.sql);
      } finally {
        await agent.harness.close(ctx);
      }
    },
  );

describe("a row's one line", () => {
  it("turns line breaks into spaces, then replaces what could hide or reorder the rest", () => {
    expect(auditLine("  cd app\n\tnpm ci &&\r\n  npm test\u2028# ok ")).toBe(
      "cd app npm ci && npm test # ok",
    );
    expect(auditLine("echo \u202Egnp.exe\u200B\u0007")).toBe("echo \uFFFDgnp.exe\uFFFD\uFFFD");
  });

  it("is cut to the limit, never inside a character", () => {
    expect(auditLine("x".repeat(MAX_AUDIT_SUMMARY))).toBe("x".repeat(MAX_AUDIT_SUMMARY));
    const cut = auditLine("😀".repeat(400));
    expect([...cut]).toHaveLength(MAX_AUDIT_SUMMARY);
    expect(cut).toBe(`${"😀".repeat(MAX_AUDIT_SUMMARY - 1)}…`);
  });

  it("says what changed in a list of folders, and nothing when only the order did", () => {
    expect(rootsChange(["/a", "/b"], ["/b", "/a"])).toBeUndefined();
    expect(rootsChange(["/a"], ["/b", "/c"])).toBe("Added /b, /c. Removed /a");
    const many = rootsChange(["/gone"], [`/${"x".repeat(900)}`])!;
    expect(many).toContain("Removed /gone");
    expect(auditLine(many)).toBe(many);
  });
});

describe("what the tools leave in the activity list", () => {
  it("lists a card's answer and then the call, once each, and later calls without a card", () =>
    using(async (agent) => {
      await agent.call(
        "bash",
        { command: "npm test" },
        {
          whileAsked: async () => {
            await agent.asked();
            // Nothing while it waits.
            expect(agent.rows()).toEqual([]);
            await agent.decide("approve");
          },
        },
      );
      expect(agent.rows()).toEqual([
        expect.objectContaining({
          kind: "tool",
          outcome: "ok",
          summary: "bash: npm test",
          computer: DESK,
          computerName: "Desk PC",
          conversationId: Number(agent.bot),
        }),
        expect.objectContaining({
          kind: "grant",
          outcome: "approved",
          summary: "May change files and run commands for 15 minutes",
          computer: DESK,
          computerName: "Desk PC",
          conversationId: Number(agent.bot),
        }),
      ]);
      agent.news();
      await agent.call("write", { path: "b.txt", content: "b" });
      expect(agent.news()).toEqual(["tool ok write: b.txt"]);
      agent.clock.now += 16 * 60_000;
      await agent.call(
        "write",
        { path: "b.txt", content: "b" },
        { whileAsked: () => agent.decide("approve", "1h") },
      );
      expect(agent.news()).toEqual([
        "grant approved May change files and run commands for 1 hour",
        "tool ok write: b.txt",
      ]);
    }));

  it("follows the owner's rules on work another bot passed on, and refuses a reminder's (MIPI-246)", () =>
    using(async (agent) => {
      const read: [string, Args] = ["read", { path: "a.txt" }];
      const run: [string, Args] = ["bash", { command: "npm test" }];
      // As when asked directly: reading runs, a command asks the PC's own card. A cobot follows its bot's switch.
      for (const id of [agent.bot, agent.cobot]) {
        const direct = await agent.call(...read, { id });
        expect(await agent.call(...read, { id, door: "bot-web" })).toBe(direct);
        let asked = false;
        await agent.call(...run, {
          id,
          door: "bot-web",
          whileAsked: async () => {
            await agent.asked();
            asked = true;
            await agent.decide("deny");
          },
        });
        expect(asked).toBe(true);
      }
      agent.news();
      // No card for a reminder's, or for work nobody the owner's started: these end by themselves.
      for (const door of ["bot-sched", "bot", "relay"]) {
        expect(await agent.call(...run, { door })).toBe(true);
        expect(agent.news()).toEqual([
          expect.stringContaining("Not on the owner's own turn: bash: npm test"),
        ]);
      }
      // The setup tools stay with MiPi and purpose bots.
      expect(await agent.call("computer_setup", {}, { id: agent.cobot, door: "bot-web" })).toBe(
        true,
      );
    }));

  it("lists a no and an unanswered card on the PC they named, and no call", () =>
    using(async (agent) => {
      await agent.call("bash", { command: "ls" }, { whileAsked: () => agent.decide("deny") });
      await agent.call(
        "bash",
        { command: "ls" },
        {
          whileAsked: async () => {
            await agent.asked();
            // The PC goes while the card waits: its row still names it.
            agent.store.removeComputer(DESK);
            agent.clock.now += DEFAULT_APPROVAL_TTL_MS + 1;
            agent.harness.resume();
          },
        },
      );
      expect(agent.rows().map(({ computer, computerName }) => [computer, computerName])).toEqual([
        [DESK, "Desk PC"],
        [DESK, "Desk PC"],
      ]);
      expect(agent.news()).toEqual([
        "grant denied Asked to change files and run commands",
        "grant denied Asked to change files and run commands: the card expired unanswered",
      ]);
    }));

  it("lists a yes that no longer held as refused, once, and no call", () =>
    using(async (agent) => {
      const after = async (change: () => unknown) => {
        await agent.call(
          "bash",
          { command: "ls" },
          {
            whileAsked: async () => {
              await agent.asked();
              await change();
              await agent.decide("approve");
            },
          },
        );
        return agent.news();
      };
      const held = "grant refused Asked to change files and run commands: approved, but ";
      expect(await after(() => agent.harness.commit((tx) => noteHalt(tx, agent.bot), ctx))).toEqual(
        [`${held}the chat was stopped or reset while the card waited.`],
      );
      const paused = await after(() => agent.store.setEnabled(false));
      expect(paused).toEqual([expect.stringContaining(`${held}Computers is turned off`)]);
      agent.store.setEnabled(true);
      const revoked = await after(() => agent.store.revoke(DESK));
      expect(revoked).toHaveLength(1);
      expect(revoked[0]).toContain(held);
      // Someone else joined the turn meanwhile: the card's row says it, not a second one.
      agent.store.putGrant(DESK, "grant", "hash", Date.now());
      const joined = vi.spyOn(Origins.prototype, "runInputs");
      const refused = await after(() =>
        joined.mockResolvedValue([{ door: "relay", authority: "external" }] as never),
      );
      joined.mockRestore();
      expect(refused).toEqual([
        `${held}the owner's computers are used only on the owner's own turns, never from a reminder, a wake or the relay, also through another bot.`,
      ]);
      expect(agent.runtime.pc.ops).toEqual([]);
    }));

  it("says how a call ended: a rule's refusal, the PC's own error, a lost session, an exit code", () =>
    using(async (agent) => {
      await agent.allow();
      const { runtime } = agent;
      const edits = [{ oldText: "App", newText: "X" }];
      for (const [tool, args, expected] of [
        ["read", { path: "README.md" }, "ok"],
        ["read", { path: ".env" }, "refused"],
        ["read", { path: "gone.md" }, "error"],
        ["edit", { path: ".env", edits }, "refused"],
        ["edit", { path: "gone.md", edits }, "error"],
        ["edit", { path: "README.md", edits: [{ oldText: "nowhere", newText: "X" }] }, "error"],
        ["write", { path: "escape/x", content: "x" }, "refused"],
        ["computer_files", { path: APP }, "ok"],
        ["computer_files", { path: "/home/me/private" }, "refused"],
        ["computer_files", { path: `${APP}/gone` }, "error"],
        ["computer_folders", { path: "/home/me/.ssh" }, "refused"],
      ] as const) {
        await agent.call(tool, args as never);
        const path = (args as { path: string }).path;
        expect(agent.news(), `${tool} ${path}`).toEqual([`tool ${expected} ${tool}: ${path}`]);
      }
      runtime.pc.run = async () => 2;
      await agent.call("bash", { command: "false" });
      runtime.pc.run = async () => {
        throw new SessionLost("gone");
      };
      await agent.call("powershell", { command: "sleep" });
      runtime.pc.run = async () => {
        throw new PiEnvError("timeout", "late");
      };
      await agent.call("bash", { command: "sleep 9" });
      runtime.down = new ComputerOffline("The computer is offline");
      await agent.call("read", { path: "README.md" });
      await agent.call("computer_folders", {});
      // Paused in the moment between the checks and the session.
      runtime.down = new ComputersOff();
      await agent.call("read", { path: "README.md" });
      expect(agent.news()).toEqual([
        "tool error bash: false",
        "tool error powershell: sleep",
        "tool error bash: sleep 9",
        "tool error read: README.md",
        "tool error computer_folders: the home folder",
        "tool refused read: README.md",
      ]);
      runtime.down = undefined;
      agent.store.setRoots(DESK, []);
      await agent.call("computer_files", { path: APP });
      expect(agent.news()).toEqual([`tool refused computer_files: ${APP}`]);
    }));

  it("has a command's row before it starts, and leaves it aborted when the chat is stopped", () =>
    using(async (agent) => {
      await agent.allow();
      let running = () => {};
      const isRunning = new Promise<void>((resolve) => (running = resolve));
      agent.runtime.pc.run = (_json, print, signal) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener("abort", () => reject(new PiEnvError("aborted", "")));
          print("half way");
          running();
        });
      await agent.start([["bash", { command: "sleep 300" }]]);
      await isRunning;
      expect(agent.rows().map(({ outcome, summary }) => [outcome, summary])).toEqual([
        ["aborted", "bash: sleep 300"],
      ]);
      await (await agent.harness.conversation(agent.bot, ctx))!.abort(ctx);
      expect(agent.news()).toEqual(["tool aborted bash: sleep 300"]);
    }));

  it("lists a reminder's, a relay's and a cobot's refused calls with no PC, and nothing for the rest", () =>
    using(async (agent) => {
      await agent.call("bash", { command: "make" }, { door: "sched" });
      await agent.call("read", { path: "README.md" }, { door: "relay" });
      await agent.call("computer_setup", {}, { id: agent.cobot });
      expect(agent.rows().map(({ computer, computerName }) => [computer, computerName])).toEqual([
        [null, null],
        [null, null],
        [null, null],
      ]);
      expect(agent.news()).toEqual([
        "tool refused Not on the owner's own turn: bash: make",
        "tool refused Not on the owner's own turn: read: README.md",
        "tool refused Not for a cobot or a side chat: computer_setup",
      ]);
      // They only look at what MiPi knows, or name no PC there is.
      await agent.call("computer_list", {});
      await agent.call("computer_setup", {});
      await agent.call("computer_use", {});
      await agent.call("computer_files", { computer: "Attic", path: APP });
      agent.store.setEnabled(false);
      await agent.call("read", { path: "README.md" });
      expect(agent.news()).toEqual([]);
    }));

  it("lists a folder card's answer, and a folder that never got one", () =>
    using(async (agent) => {
      const add = (path: string, whileAsked?: () => Promise<void>) =>
        agent.call("computer_add_folder", { path }, whileAsked === undefined ? {} : { whileAsked });
      const music = "/home/me/Music";
      await add(music, () => agent.decide("deny"));
      await add(music, async () => {
        await agent.asked();
        agent.clock.now += DEFAULT_APPROVAL_TTL_MS + 1;
        agent.harness.resume();
      });
      await add(music, async () => {
        await agent.asked();
        agent.store.setEnabled(false);
        await agent.decide("approve");
      });
      agent.store.setEnabled(true);
      expect(agent.news()).toEqual([
        `roots denied Asked to add ${music}`,
        `roots denied Asked to add ${music}: the card expired unanswered`,
        `roots refused Asked to add ${music}: approved, but Computers was turned off`,
      ]);
      await add(music, async () => {
        await agent.asked();
        // Added in Settings meanwhile: the card changes nothing.
        agent.store.setRoots(DESK, [APP, music]);
        await agent.decide("approve");
      });
      expect(agent.news()).toEqual([`tool ok computer_add_folder: ${music}`]);
      agent.store.setRoots(DESK, [APP]);
      await add(music, () => agent.decide("approve"));
      expect(agent.rows()[0]).toMatchObject({ computer: DESK, computerName: "Desk PC" });
      expect(agent.news()).toEqual([`roots approved Added ${music}`]);
      // No card: allowed already, a home folder, a link, and nothing there.
      for (const path of [music, "/home/me", "/home/me/projects", "/home/me/nothing"]) {
        await add(path);
      }
      expect(agent.news()).toEqual([
        `tool ok computer_add_folder: ${music}`,
        "tool refused computer_add_folder: /home/me",
        "tool refused computer_add_folder: /home/me/projects",
        "tool error computer_add_folder: /home/me/nothing",
      ]);
    }));

  it("never holds what a file has, what is written to it, or what a command printed", () =>
    using(async (agent, sql) => {
      const { pc } = agent.runtime;
      pc.file(`${APP}/notes.md`, "READ-CONTENT here");
      pc.run = async (_json, print) => {
        print("PRINTED-STDOUT");
        print("PRINTED-STDERR", undefined, "stderr");
        return 1;
      };
      await agent.allow();
      await agent.call("read", { path: "notes.md" });
      await agent.call("write", { path: "new.md", content: "WRITTEN-CONTENT" });
      await agent.call("edit", {
        path: "notes.md",
        edits: [{ oldText: "READ-CONTENT", newText: "EDITED-CONTENT" }],
      });
      await agent.call("bash", { command: "cat <<X\n\u202Ehello\nX" });
      await agent.call("write", { path: "x.md", content: "WRITTEN-CONTENT" }, { door: "sched" });
      const table = JSON.stringify(sql.exec(`SELECT * FROM ${AUDIT_TABLE}`).toArray());
      expect(table).not.toMatch(/CONTENT|PRINTED/);
      expect(agent.news()).toEqual([
        "tool ok read: notes.md",
        "tool ok write: new.md",
        "tool ok edit: notes.md",
        "tool error bash: cat <<X \uFFFDhello X",
        "tool refused Not on the owner's own turn: write: x.md",
      ]);
    }));

  it("doesn't change a call's result when its row can't be settled", () =>
    using(async (agent) => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      agent.runtime.settle = () => {
        throw new Error("disk full");
      };
      await agent.allow();
      expect(await agent.call("write", { path: "b.txt", content: "b" })).toBe(false);
      expect(agent.runtime.pc.text(`${APP}/b.txt`)).toBe("b");
      expect(agent.news()).toEqual(["tool aborted write: b.txt"]);
      expect(said).toHaveBeenCalledWith("computers.audit", "Error: disk full");
      said.mockRestore();
    }));
});

describe("the table", () => {
  it("keeps the newest rows up to its cap, pages back through them, and settles a row once", () =>
    runInDurableObject(
      env.AGENT.getByName(`pc-audit-table-${Date.now()}`),
      async (_instance, state) => {
        const store = new ComputerStore(state.storage.sql);
        const other = "1123abcd-4567-4890-abcd-ef0123456789";
        const total = MAX_AUDIT_ROWS + 25;
        for (let index = 1; index <= total; index++) {
          store.addAudit(
            {
              kind: "tool",
              outcome: "aborted",
              computer: { id: index % 5 === 0 ? other : DESK, name: "PC" },
              summary: `call ${index}`,
            },
            index,
          );
        }
        const all = store.audit({ limit: total });
        expect(all.hasMore).toBe(false);
        expect(all.rows).toHaveLength(MAX_AUDIT_ROWS);
        expect(all.rows[0]).toMatchObject({ id: total, summary: `call ${total}` });
        expect(all.rows.at(-1)!.id).toBe(26);

        const paged: number[] = [];
        let before: number | undefined;
        for (;;) {
          const page = store.audit({
            limit: 40,
            computer: other,
            ...(before === undefined ? {} : { before }),
          });
          paged.push(...page.rows.map(({ id }) => id));
          if (!page.hasMore) break;
          before = page.rows.at(-1)!.id;
        }
        expect(paged).toEqual(all.rows.map(({ id }) => id).filter((id) => id % 5 === 0));

        store.settleAudit(total, "ok");
        store.settleAudit(total, "error");
        // One that was dropped meanwhile: nothing to settle.
        store.settleAudit(1, "ok");
        expect(store.audit({ limit: 1 }).rows[0]!.outcome).toBe("ok");
      },
    ));
});
