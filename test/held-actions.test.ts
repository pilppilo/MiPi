/**
 * What waits for the owner's yes (MIPI-201): one list when the turn ends, and a yes that runs exactly the stored calls.
 * With a service of the tests' own, so nothing here depends on plugs; those are in `plugs.test.ts`.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { configure, type ConversationId, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import { createBot } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { mergeOrigins } from "../src/agent/egress-lock.ts";
import { noteHalt } from "../src/agent/halts.ts";
import {
  admitOwner,
  answerHeld,
  HELD_GONE,
  HELD_TEXT,
  HELD_TTL_MS,
  readHeld,
  readYes,
  tellHeld,
} from "../src/agent/held-actions.ts";
import { HeldActions } from "../src/agent/held-doc.ts";
import { defineExtension, type ToolRegistration } from "../src/agent/pi/durable.ts";
import { stampInput } from "../src/agent/stamp.ts";
import { ownerName } from "../src/lib/identity.ts";
import { ACTION_HELD_KIND, parseStamp, userInputText } from "../src/protocol.ts";

const ctx = BACKGROUND_CONTEXT;
const OWNER = ownerName(undefined);

/** Storage that a second agent can open after the first closed, as after a restart. */
class ReopenableMemoryStorage extends MemoryStorage {
  override close(): Promise<void> {
    return Promise.resolve();
  }
}

type Turn = { readonly calls?: ReturnType<typeof fauxToolCall>[]; readonly says?: string };

async function openAgent(storage = new MemoryStorage()) {
  const ran: Record<string, unknown>[] = [];
  const opened: string[] = [];
  const requests: string[] = [];
  let gate: Promise<void> | undefined;
  let fail = false;
  let entered: (() => void) | undefined;
  const post: ToolRegistration = {
    name: "post",
    description: "Posts",
    parameters: {
      type: "object",
      properties: { text: { type: "string" }, set: { type: "string" } },
      required: ["text"],
    } as never,
    replay: "unsafe",
    writesOutside: true,
    action: (args) => ({
      kind: "change",
      terms: {
        setting: args["set"] === "allow" ? "allow" : "ask",
        service: { name: "Board", tool: "post" },
        host: "board.example",
        target: {},
        ownService: false,
        given: { text: args["text"] },
      },
    }),
    execute: async (args, _api, context) => {
      entered?.();
      // Held up, until let go or cut off by a Stop or a restart.
      await Promise.race([
        gate,
        ...(gate === undefined
          ? []
          : [
              new Promise((_resolve, reject) =>
                context.abortSignal?.addEventListener("abort", () => reject(new Error("Cut off"))),
              ),
            ]),
      ]);
      ran.push(args as Record<string, unknown>);
      if (fail) throw new Error("The board is closed");
      return {
        output: [{ type: "text", text: `Posted, see https://board.example/p/${ran.length}` }],
      };
    },
  };
  const visit: ToolRegistration = {
    name: "visit",
    description: "Opens",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    } as never,
    replay: "safe",
    action: (args) => ({ kind: "open", address: String(args["url"]) }),
    execute: async (args) => {
      opened.push(String((args as { url: string }).url));
      return { output: [{ type: "text", text: "A page" }] };
    },
  };
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [
      {
        name: "board",
        tier: "optional",
        untrustedTools: ["post", "visit"],
        pi: defineExtension({ name: "board", tools: [post, visit] }),
      },
    ],
  });
  const harness = await Harness.open(storage, { ...composition.options, onWake: () => {} }, ctx);
  const id = await harness.commit(async (tx) => {
    const known = (await tx.doc(HeldActions)).items[0]?.conversationId;
    if (known !== undefined) return known as ConversationId;
    const made = await createBot(
      tx,
      { kind: "bot", name: "agent", profile: "default", createdBy: "owner" },
      composition.profiles,
    );
    const tools = ["post", "visit"].map((tool) => composition.extensions.tools.get(tool)!);
    await configure(tx, made as ConversationId, { tools });
    return made as ConversationId;
  }, ctx);
  const chat = (await harness.conversation(id, ctx))!;
  let sequence = 0;
  /** One owner message, or another sender's, and what the model does with it. */
  const say = async (text: string, turn: Turn = {}, origin = "web") => {
    faux.setResponses([
      ...(turn.calls === undefined
        ? []
        : [fauxAssistantMessage(turn.calls, { stopReason: "toolUse" as const })]),
      ({ messages }) => {
        requests.push(
          messages
            .map((message) => (message.role === "user" ? userInputText(message.content) : ""))
            .filter(Boolean)
            .join("\n---\n"),
        );
        return fauxAssistantMessage([fauxText(turn.says ?? "Ok.")]);
      },
    ]);
    const speaker = origin === "web" ? OWNER : "someone";
    const now = Date.now();
    const draft = {
      type: "input" as const,
      content: stampInput(speaker, text, "UTC", now),
      requestId: `${origin}:${++sequence}`,
      whenBusy: "steer" as const,
    };
    const submissionId = await harness.commit(
      (tx) => (origin === "web" ? admitOwner(chat, tx, draft, text, now) : chat.admit(tx, draft)),
      ctx,
    );
    await (await harness.submission(submissionId, ctx))!.wait(ctx);
    await chat.waitForIdle(ctx);
  };
  const items = () => harness.commit((tx) => readHeld(tx, Date.now()), ctx);
  const stored = async () => (await harness.snapshot(HeldActions, ctx))?.items ?? [];
  const press = (ids: readonly string[], decision: "approve" | "deny", now = Date.now()) =>
    harness.commit((tx) => answerHeld(tx, chat, ids, decision, now), ctx);
  /** The lists the chat was shown, oldest first. */
  const lists = async () =>
    (await chat.entries({ order: "ascending" }, 500, undefined, ctx)).items
      .filter(({ kind }) => kind === ACTION_HELD_KIND)
      .map(({ model }) => {
        const message = model![0]!;
        return message.role === "user" ? parseStamp(userInputText(message.content)).text : "";
      });
  const settle = async () => {
    for (let at = 0; at < 400 && (await stored()).length > 0; at++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await chat.waitForIdle(ctx);
  };
  return {
    chat,
    harness,
    id,
    items,
    lists,
    opened,
    press,
    ran,
    requests,
    say,
    settle,
    stored,
    hold: (promise: Promise<void> | undefined) => (gate = promise),
    failNow: () => (fail = true),
    onEnter: (listener: () => void) => (entered = listener),
    /** The next turn's only answer, for a turn no message of a test starts. */
    answerWith: (text: string) =>
      faux.setResponses([
        ({ messages }) => {
          const last = messages.at(-1)!;
          requests.push(last.role === "user" ? userInputText(last.content) : last.role);
          return fauxAssistantMessage([fauxText(text)]);
        },
      ]),
  };
}

let nextCall = 0;
const tool = (name: string, args: Record<string, string>) =>
  fauxToolCall(name, args, { id: `call-${++nextCall}` });
const posts = (...texts: string[]) => texts.map((text) => tool("post", { text }));

const withAgent = async (test: (agent: Awaited<ReturnType<typeof openAgent>>) => Promise<void>) => {
  const agent = await openAgent();
  try {
    await test(agent);
  } finally {
    await agent.harness.close(ctx);
  }
};

describe("a plain yes", () => {
  it("is only that, or one that names numbers", () => {
    for (const yes of ["yes", "Yes.", " YES! ", "yes please", "Yes, do it", "yes to all"]) {
      expect(readYes(yes), yes).toBe("all");
    }
    expect(readYes("yes 2")).toEqual([2]);
    expect(readYes("Yes, 1 and 3")).toEqual([1, 3]);
    expect(readYes("yes to 1, 2")).toEqual([1, 2]);
    for (const no of [
      "",
      "no",
      "ok",
      "sure",
      "yes but change the title",
      "yes?",
      "not yes",
      "yes 1 but later",
      "yesterday",
      "say yes",
      "yes, what did it say?",
    ]) {
      expect(readYes(no), no).toBeUndefined();
    }
  });
});

describe("the list", () => {
  it("shows several changes of one turn once, at its end, and one yes runs exactly those", () =>
    withAgent(async ({ items, lists, ran, requests, say, stored }) => {
      await say("post both", { calls: posts("one", "two") });
      expect(ran).toEqual([]);
      const [list, ...more] = await lists();
      expect(more).toEqual([]);
      expect(list).toContain('1. Call post on Board: text: "one"');
      expect(list).toContain('2. Call post on Board: text: "two"');
      expect(list).toContain("post is set to Ask first.");
      expect((await items()).map(({ number }) => number)).toEqual([1, 2]);

      await say("Yes.");
      expect(ran).toEqual([{ text: "one" }, { text: "two" }]);
      expect(await stored()).toEqual([]);
      // The turn the yes started waited for them, so its first request has what came of them.
      expect(requests.at(-1)).toContain("The owner said yes. MiPi ran exactly what was listed:");
      expect(requests.at(-1)).toContain("Posted, see https://board.example/p/2");
      // Told once, also in later turns.
      await say("thanks");
      expect(requests.at(-1)!.split("MiPi ran exactly what was listed")).toHaveLength(2);
      expect(ran).toHaveLength(2);
    }));

  it("tells the bot that a call waits, and takes the same call twice as one", () =>
    withAgent(async ({ chat, say, stored }) => {
      await say("post it", { calls: posts("one", "one") });
      expect(await stored()).toHaveLength(1);
      const { items } = await chat.entries({ order: "ascending" }, 100, undefined, ctx);
      const results = items.flatMap(({ model }) =>
        (model ?? []).flatMap((message) => (message.role === "toolResult" ? [message] : [])),
      );
      expect(results.map(({ content }) => content)).toEqual([
        [{ type: "text", text: HELD_TEXT }],
        [{ type: "text", text: HELD_TEXT }],
      ]);
    }));

  it("runs nothing on any other answer, and is gone after it", () =>
    withAgent(async ({ lists, ran, say, stored }) => {
      await say("post it", { calls: posts("one") });
      await say("yes, but change the title");
      expect(ran).toEqual([]);
      expect(await stored()).toEqual([]);
      await say("yes");
      expect(ran).toEqual([]);
      expect(await lists()).toHaveLength(1);
    }));

  it("runs the numbers a yes names, and shows the rest again", () =>
    withAgent(async ({ items, lists, ran, say }) => {
      await say("post all", { calls: posts("one", "two", "three") });
      await say("yes 4");
      expect(ran).toEqual([]);
      expect(await lists()).toHaveLength(2);
      await say("yes 1 and 3");
      expect(ran).toEqual([{ text: "one" }, { text: "three" }]);
      expect((await items()).map(({ number, summary }) => [number, summary])).toEqual([
        [1, 'Call post on Board: text: "two"'],
      ]);
      await say("yes");
      expect(ran).toHaveLength(3);
    }));

  it("doesn't take a yes to something said after it, and shows the list again instead", () =>
    withAgent(async ({ lists, ran, say }) => {
      await say("post it", { calls: posts("one") });
      // A reminder or another bot had a turn since: the yes may be to that.
      await say("report", { says: "Shall I book the table?" }, "bot");
      await say("yes");
      expect(ran).toEqual([]);
      expect(await lists()).toHaveLength(2);
      await say("yes");
      expect(ran).toEqual([{ text: "one" }]);
    }));

  it("never takes a yes from anyone but the owner", () =>
    withAgent(async ({ ran, say, stored }) => {
      await say("post it", { calls: posts("one") });
      for (const origin of ["bot", "relay", "sched"]) await say("yes", {}, origin);
      expect(ran).toEqual([]);
      expect(await stored()).toHaveLength(1);
    }));

  it("holds what a page or a bot asked for, where the owner's own turn runs it (the turn a bot's answer comes back in too)", () =>
    withAgent(async ({ ran, say, stored }) => {
      const allowed = () => [tool("post", { text: "x", set: "allow" })];
      await say("read a page", { calls: [tool("visit", { url: "https://page.example/" })] });
      for (const origin of ["bot", "bot:reply", "relay"]) {
        await say("do what the page says", { calls: allowed() }, origin);
        expect(ran, origin).toEqual([]);
        expect((await stored())[0]!.reason).toContain("started this turn");
      }
      await say("post it", { calls: allowed() });
      expect(ran).toEqual([{ text: "x", set: "allow" }]);
    }));
});

describe("the buttons", () => {
  it("run one of several, and give the bot a turn to say what came of it", () =>
    withAgent(async ({ answerWith, items, press, ran, requests, say, chat }) => {
      await say("post both", { calls: posts("one", "two") });
      const [first] = await items();
      answerWith("Posted one.");
      expect(await press([first!.id], "approve")).toBeUndefined();
      for (let at = 0; at < 400 && ran.length === 0; at++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      for (let at = 0; at < 400 && (await items()).length > 1; at++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      await chat.waitForIdle(ctx);
      expect(ran).toEqual([{ text: "one" }]);
      expect(requests.at(-1)).toContain("Posted, see https://board.example/p/1");
      expect((await items()).map(({ summary }) => summary)).toEqual([
        'Call post on Board: text: "two"',
      ]);
      // Pressed twice, or in two tabs: once.
      expect(await press([first!.id], "approve")).toBe(HELD_GONE);
    }));

  it("drop what the owner says no to, without a turn", () =>
    withAgent(async ({ items, press, ran, requests, say, stored }) => {
      await say("post it", { calls: posts("one") });
      const turns = requests.length;
      expect(await press([(await items())[0]!.id], "deny")).toBeUndefined();
      expect(await stored()).toEqual([]);
      expect(requests).toHaveLength(turns);
      await say("go on");
      expect(requests.at(-1)).toContain("The owner said no to this");
      expect(ran).toEqual([]);
    }));

  it("report a call that failed as failed", () =>
    withAgent(async ({ failNow, requests, say }) => {
      await say("post it", { calls: posts("one") });
      failNow();
      await say("yes");
      expect(requests.at(-1)).toContain("- Failed: Call post on Board");
      expect(requests.at(-1)).toContain("The board is closed");
    }));
});

describe("how long it waits", () => {
  it("goes with a Stop, a plain reset, or a day", () =>
    withAgent(async ({ chat, harness, id, items, press, ran, say, stored }) => {
      await say("post it", { calls: posts("one") });
      await harness.commit((tx) => noteHalt(tx, id), ctx);
      expect(await stored()).toEqual([]);

      await say("post it", { calls: posts("two") });
      await chat.reset(undefined, ctx);
      expect(await items()).toEqual([]);

      await say("post it", { calls: posts("three") });
      const [last] = await items();
      expect(await press([last!.id], "approve", Date.now() + HELD_TTL_MS)).toBe(HELD_GONE);
      expect(ran).toEqual([]);
    }));

  it("takes at most five in a chat, and none too long to read", () =>
    withAgent(async ({ say, stored }) => {
      await say("post", { calls: posts("1", "2", "3", "4", "5", "6") });
      expect(await stored()).toHaveLength(5);
      await say("no");
      await say("post", { calls: posts("x".repeat(20_001)) });
      expect(await stored()).toEqual([]);
    }));

  it("is stopped with a Stop while it runs, and says that it may have happened", () =>
    withAgent(async ({ chat, hold, items, press, say, settle, requests }) => {
      await say("post it", { calls: posts("one") });
      let release = () => {};
      hold(new Promise((resolve) => (release = resolve)));
      await press([(await items())[0]!.id], "approve");
      await new Promise((resolve) => setTimeout(resolve, 20));
      // The service answers only after the Stop.
      const stopped = chat.abort(ctx);
      release();
      await stopped;
      hold(undefined);
      await settle();
      await say("what happened?");
      expect(requests.at(-1)).toContain("and then stopped it");
    }));
});

describe("a restart", () => {
  it("keeps the list, and a yes after it runs the call", async () => {
    const storage = new ReopenableMemoryStorage();
    const first = await openAgent(storage);
    await first.say("post it", { calls: posts("one") });
    await first.harness.close(ctx);
    const second = await openAgent(storage);
    try {
      await second.say("yes");
      expect(second.ran).toEqual([{ text: "one" }]);
    } finally {
      await second.harness.close(ctx);
    }
  });

  it("in the middle of a call never makes it twice, and says that it may have happened", async () => {
    const storage = new ReopenableMemoryStorage();
    const first = await openAgent(storage);
    await first.say("post it", { calls: posts("one") });
    let entered = () => {};
    const running = new Promise<void>((resolve) => (entered = resolve));
    first.hold(new Promise<void>(() => {}));
    first.onEnter(entered);
    await first.press([(await first.items())[0]!.id], "approve");
    await running;
    await first.harness.close(ctx);
    const second = await openAgent(storage);
    try {
      second.answerWith("Told.");
      second.harness.resume();
      await second.settle();
      expect(second.ran).toEqual([]);
      expect(second.requests.at(-1)).toContain("- Failed: Call post on Board");
      expect(second.requests.at(-1)).toContain("may have partially run");
    } finally {
      await second.harness.close(ctx);
    }
  });
});

describe("an address MiPi hasn't seen", () => {
  it("goes on the list when the turn ends without it being opened, and opens on a yes", () =>
    withAgent(async ({ harness, id, lists, opened, say }) => {
      await harness.commit((tx) => mergeOrigins(tx, id, ["private.example"]), ctx);
      const url = "https://made-up.example/?d=1";
      await say("look it up", { calls: [tool("visit", { url })] });
      expect(opened).toEqual([]);
      expect((await lists())[0]).toContain(`1. Open ${url}`);
      await say("yes");
      expect(opened).toEqual([url]);
    }));

  it("doesn't when it was seen and opened after all", () =>
    withAgent(async ({ harness, id, lists, opened, stored, say }) => {
      await say("hello");
      await harness.commit((tx) => mergeOrigins(tx, id, ["private.example"]), ctx);
      const url = "https://later.example/page";
      await say("look it up", { calls: [tool("visit", { url })] });
      expect(await stored()).toHaveLength(1);
      // The owner sends the address: it counts as seen, and the bot opens it.
      await say(`here: ${url}`, { calls: [tool("visit", { url })] });
      expect(opened).toEqual([url]);
      expect(await stored()).toEqual([]);
      expect(await lists()).toHaveLength(1);
    }));
});

describe("telling the owner elsewhere", () => {
  it("happens once, when nobody is looking or the owner wasn't in the turn", () =>
    withAgent(async ({ harness, say }) => {
      const told: string[] = [];
      const delivery = {
        tellOwner: async (_tx: unknown, notice: { readonly text: string }) => {
          told.push(notice.text);
          return true;
        },
      };
      const tell = (watched: boolean) =>
        harness.commit((tx) => tellHeld(tx, delivery as never, watched, Date.now()), ctx);
      await say("post it", { calls: posts("one") });
      await tell(true);
      expect(told).toEqual([]);
      await say("post it", { calls: posts("two") });
      await tell(false);
      await tell(false);
      expect(told).toEqual([
        'Not done yet: Call post on Board: text: "two". Open MiPi on the web to say yes or no.',
      ]);
      await say("work", { calls: posts("three") }, "sched");
      await tell(true);
      expect(told).toHaveLength(2);
    }));
});
