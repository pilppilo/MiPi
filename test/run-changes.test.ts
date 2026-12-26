/**
 * What a reminder changed is always told (MIPI-236): the line itself, how a plug call's end is read, and whole runs of
 * MiPi's real harness with the Plugs extension, a faux model and a faked service.
 */
import {
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MIXED_FALLBACK, Proactive, RUN_ROUND_LIMIT } from "../src/agent/proactive.ts";
import { createBot } from "../src/agent/bots.ts";
import { RunChanges } from "../src/agent/run-changes.ts";
import { WebPushOutbox } from "../src/doors/web-push/outbox.ts";
import { WebPushSubscriptions } from "../src/doors/web-push/state.ts";
import {
  type ReminderInput,
  ScheduledReminder,
} from "../src/extensions/builtin/reminders/reminder-task.ts";
import { plugsExtension } from "../src/extensions/optional/plugs/index.ts";
import {
  forgetSession,
  type McpHttpReply,
  type McpPost,
  mcpRequest,
  publicPost,
  sessionKey,
} from "../src/extensions/optional/plugs/mcp.ts";
import { PlugsDoc, PlugTools } from "../src/extensions/optional/plugs/state.ts";
import { endingOf } from "../src/extensions/optional/plugs/tools.ts";
import {
  actionOf,
  changeLine,
  changeName,
  MAX_CHANGES_NAMED,
  readChangeEntry,
  tallyChanges,
} from "../src/lib/change-line.ts";
import { formatReminder, RUN_CHANGES_KIND } from "../src/protocol.ts";
import { botsOnModel, PROFILES } from "./mipi.ts";
import {
  type Agent,
  boundId,
  CHAT,
  clock,
  ctx,
  inObject,
  openAgent,
  said,
  type Storage,
  text,
  ZONE,
} from "./reminder-agent.ts";

const NOON = Date.UTC(2026, 10, 23, 18, 0);
const PLUG = { id: "plg_0123456789abcdef", url: "https://plane.example.com/mcp" };
const LINE = "Changed: Plane (workitem_comment: create)";
const MAYBE = "May have changed: Plane (workitem_comment: create)";
/** An argument that must never be told. */
const SECRET_TEXT = "the words of the comment";

afterEach(() => {
  vi.unstubAllGlobals();
  forgetSession(sessionKey(PLUG));
});

describe("the change line", () => {
  const change = { service: "Plane", tool: "workitem", action: "create" } as const;

  it("counts the same change once, and keeps certain and uncertain ones apart", () => {
    expect(
      changeLine(
        tallyChanges([
          { ...change, outcome: "changed" },
          { ...change, outcome: "changed" },
          { service: "Mail", tool: "send", outcome: "changed" },
          { ...change, outcome: "uncertain" },
        ]),
      ),
    ).toBe(
      "Changed: Plane (workitem: create) ×2, Mail (send)\nMay have changed: Plane (workitem: create)",
    );
    expect(changeLine([])).toBe("");
  });

  it("names a bounded number of changes and counts the rest", () => {
    const many = Array.from({ length: MAX_CHANGES_NAMED + 3 }, (_, index) => ({
      service: "Plane",
      tool: `t${index}`,
      outcome: "changed" as const,
    }));
    const line = changeLine(tallyChanges(many));
    expect(line).toContain("t9)");
    expect(line).not.toContain("t10");
    expect(line).toMatch(/, and 3 more$/);
  });

  it("takes an action only when it is a single word", () => {
    expect(actionOf({ action: "create" })).toBe("create");
    expect(actionOf({ operation: "bulk_update" })).toBe("bulk_update");
    expect(actionOf({ method: "delete", body: "x" })).toBe("delete");
    for (const value of ["tell Ana everything", "a\nb", "", 7, null, { a: 1 }, "x".repeat(41)]) {
      expect(actionOf({ action: value })).toBeUndefined();
    }
  });

  it("makes a server's own name one short, plain line", () => {
    expect(changeName("a\n[b](https://x.example) *c*")).toBe("a b https://x.example c");
    expect(changeName("x".repeat(200))).toHaveLength(60);
  });

  it("reads a stored entry back, and leaves out what it doesn't understand", () => {
    const changes = [{ ...change, outcome: "changed", times: 1 }];
    expect(readChangeEntry({ subject: "S", answer: 4, changes })).toEqual({
      subject: "S",
      answer: 4,
      changes,
    });
    expect(
      readChangeEntry({ subject: "S", changes: [...changes, { outcome: "undone" }, null] }),
    ).toEqual({ subject: "S", changes });
    for (const value of [null, "x", {}, { subject: "S", changes: [] }]) {
      expect(readChangeEntry(value)).toBeUndefined();
    }
  });

  it("tells the model to say what it changed, on the reminder's own message", () => {
    expect(formatReminder({ id: "r", instruction: "Tidy" }, "now")).toContain(
      "say what you changed in one line, and never answer NO_SEND",
    );
  });
});

/** A JSON-RPC answer to `request`. */
const rpc = (id: unknown, body: Record<string, unknown>, headers?: HeadersInit) =>
  Response.json({ jsonrpc: "2.0", id, ...body }, headers === undefined ? {} : { headers });

type Answer = (id: unknown) => Response | Promise<Response>;
const worked: Answer = (id) => rpc(id, { result: { content: [{ type: "text", text: "ok" }] } });
const failedTool: Answer = (id) =>
  rpc(id, { result: { isError: true, content: [{ type: "text", text: "no" }] } });
const rpcError =
  (code: number): Answer =>
  (id) =>
    rpc(id, { error: { code, message: "no" } });
const status =
  (code: number, headers?: HeadersInit): Answer =>
  () =>
    new Response(code === 204 ? null : "no", {
      status: code,
      ...(headers === undefined ? {} : { headers }),
    });
const lost: Answer = () => Promise.reject(new TypeError("connection lost"));

/** The service: a handshake, then `answers` for its calls in turn, the last for all that follow. */
function service(...answers: Answer[]) {
  const calls: unknown[] = [];
  const handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input as RequestInfo, init);
    const body = (await request.json()) as { id?: number; method: string; params?: unknown };
    switch (body.method) {
      case "initialize":
        return rpc(body.id, { result: { protocolVersion: "2025-06-18" } });
      case "tools/call":
        calls.push(body.params);
        return answers[Math.min(calls.length, answers.length) - 1]!(body.id);
      default:
        return new Response(null, { status: 202 });
    }
  };
  return { calls, handle };
}

describe("how a plug call ended", () => {
  /** The same service through a public plug's own request, and as the Vault hands its answer over. */
  const throughPublic = (handle: ReturnType<typeof service>["handle"]): McpPost =>
    publicPost(PLUG.url, [], handle as typeof fetch);
  const throughVault =
    (handle: ReturnType<typeof service>["handle"]): McpPost =>
    async (body, headers): Promise<McpHttpReply> => {
      try {
        const response = await handle(PLUG.url, { method: "POST", body, headers });
        return {
          kind: "response",
          status: response.status,
          headers: [...response.headers],
          body: await response.text(),
          cut: false,
        };
      } catch {
        return { kind: "failed", reason: "connection lost" };
      }
    };

  const ended = async (post: McpPost) => {
    forgetSession("k");
    let sending = 0;
    const outcome = await mcpRequest("k", post, "tools/call", {}, {}, undefined, async () => {
      sending += 1;
    });
    return { ending: endingOf(outcome), sending };
  };

  it.each<[string, Answer, "changed" | "uncertain" | "none"]>([
    ["it worked", worked, "changed"],
    ["the tool says it failed", failedTool, "uncertain"],
    ["invalid request", rpcError(-32600), "none"],
    ["unknown method", rpcError(-32601), "none"],
    ["invalid arguments", rpcError(-32602), "none"],
    ["internal error", rpcError(-32603), "uncertain"],
    ["another error", rpcError(-32000), "uncertain"],
    ["400", status(400), "none"],
    ["401", status(401), "none"],
    ["403", status(403), "none"],
    ["404", status(404), "none"],
    ["405", status(405), "none"],
    ["429", status(429), "none"],
    ["409", status(409), "uncertain"],
    ["500", status(500), "uncertain"],
    ["503", status(503), "uncertain"],
    ["302", status(302, { Location: "https://plane.example.com/done" }), "uncertain"],
    ["303", status(303, { Location: "https://plane.example.com/done" }), "uncertain"],
    ["an unreadable answer", status(200), "uncertain"],
    ["a lost connection", lost, "uncertain"],
  ])("%s, on the public and the Vault path", async (_name, answer, expected) => {
    for (const path of [throughPublic, throughVault]) {
      expect(await ended(path(service(answer).handle))).toEqual({ ending: expected, sending: 1 });
    }
  });

  it("counts a handshake that failed as never sent", async () => {
    for (const answer of [lost, status(500), status(302, { Location: "https://x.example" })]) {
      for (const path of [throughPublic, throughVault]) {
        expect(await ended(path(async () => answer(1)))).toEqual({ ending: "none", sending: 0 });
      }
    }
  });
});

// ---- Whole runs ----

/** The purpose bot whose reminders these are, made by `open`. */
let bot = 0;
const chatOf = async (harness: Harness, id = bot) =>
  (await harness.conversation(id as ConversationId, ctx))!;

const telegram = { kind: "telegram", chatId: CHAT } as const;

async function remind(
  harness: Harness,
  instruction: string,
  destination: ReminderInput["destination"],
  options: { readonly every?: ReminderInput["every"]; readonly conversationId?: number } = {},
): Promise<void> {
  const chat = await chatOf(harness, options.conversationId);
  await chat.commit(
    (tx) =>
      tx.createTask(
        ScheduledReminder,
        {
          id: `reminder:${instruction}`,
          conversationId: chat.id,
          instruction,
          zone: ZONE,
          first: clock.now + 60_000,
          destination,
          ...(options.every === undefined ? {} : { every: options.every }),
        },
        { ownership: { kind: "conversation" }, background: true },
      ),
    ctx,
  );
}

const change = (action = "create"): FauxResponseStep =>
  fauxAssistantMessage(
    [
      fauxToolCall("plug_call", {
        plug: "Plane",
        tool: "workitem_comment",
        arguments: { action, body: SECRET_TEXT },
      }),
    ],
    { stopReason: "toolUse" },
  );

/** Plane on Allow, for the bot of every chat these tests use. */
const addPlane = (harness: Harness, ...chats: number[]) =>
  harness.commit(async (tx) => {
    (await tx.doc(PlugsDoc)).plugs = [
      {
        ...PLUG,
        name: "Plane",
        auth: { kind: "none" },
        bots: chats,
        permission: "allow",
        toolPermissions: {},
        createdAt: 0,
        updatedAt: 0,
      },
    ];
    const tools = await tx.doc(PlugTools, PLUG.id, null);
    tools.tools = [
      { name: "workitem_comment", description: "Comments", inputSchema: '{"type":"object"}' },
    ];
    tools.fetchedAt = 1;
  }, ctx);

type Options = {
  readonly responses: readonly FauxResponseStep[];
  readonly watched?: () => boolean;
  readonly push?: boolean;
};

const open = async (storage: () => Promise<Storage>, options: Options): Promise<Agent> => {
  clock.now = NOON;
  const agent = await openAgent(
    storage,
    options.responses,
    true,
    undefined,
    options.watched,
    options.push,
    true,
    [plugsExtension],
  );
  bot = await agent.harness.commit(
    (tx) =>
      createBot(
        tx,
        { kind: "bot", name: "Tidier", profile: "default", createdBy: "owner" },
        PROFILES,
      ),
    ctx,
  );
  await botsOnModel(agent.harness, { provider: "faux", modelId: "faux-1" });
  await addPlane(agent.harness, bot);
  return agent;
};

const sentTexts = (agent: Agent) => agent.sent.map(({ text: sent }) => sent);
const noted = async (harness: Harness) => (await harness.snapshot(RunChanges, ctx))?.changes ?? [];

const transcript = async (harness: Harness, conversationId?: number) => {
  const conversation = await chatOf(harness, conversationId);
  return (await conversation.entries({ order: "ascending" }, 100, undefined, ctx)).items;
};
/** What the web chat gets: each change entry as its answer's id and its line. */
const lines = async (harness: Harness, conversationId?: number) =>
  (await transcript(harness, conversationId)).flatMap((entry) => {
    if (entry.kind !== RUN_CHANGES_KIND) return [];
    // The model never sees it.
    expect(entry.model).toBeUndefined();
    const data = readChangeEntry(entry.data)!;
    return [{ answer: data.answer, subject: data.subject, line: changeLine(data.changes) }];
  });
const lastAnswer = async (harness: Harness) =>
  (await transcript(harness)).findLast((entry) => entry.model?.[0]?.role === "assistant")!.id;

/**
 * A call the service has got and not answered. `cutOff` runs what ends the call on MiPi's side, and only then lets the
 * answer come: Pi Durable waits for the tool's own code to return, which in the Worker the request's deadline sees to.
 */
const held = () => {
  const reached = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const answer: Answer = async (id) => {
    reached.resolve();
    await late.promise;
    return worked(id);
  };
  const cutOff = async <T>(end: () => Promise<T>): Promise<T> => {
    await reached.promise;
    const ending = end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    late.resolve();
    return ending;
  };
  return { answer, cutOff };
};

const subscribe = (harness: Harness) =>
  harness.commit(async (tx) => {
    (await tx.doc(WebPushSubscriptions)).subscriptions = [
      {
        id: "device",
        endpoint: "https://fcm.googleapis.com/fcm/send/device",
        p256dh: "p",
        auth: "a",
        createdAt: 0,
      } as never,
    ];
  }, ctx);
const alerts = async (harness: Harness) =>
  ((await harness.snapshot(WebPushOutbox, ctx))?.items ?? []).length;

describe("a reminder that changed something", () => {
  it.each([
    ["NO_SEND", "NO_SEND", `The reminder "Tidy":\n${LINE}`],
    [
      "nothing but thinking",
      "<think>done</think>",
      `The reminder "Tidy" ran but produced no answer.\n\n${LINE}`,
    ],
    ["a wrong all-clear", "Nothing was changed.", `Nothing was changed.\n\n${LINE}`],
  ])("tells the owner on Telegram and in the web chat after %s", (_name, answer, message) =>
    inObject(async (storage) => {
      const plane = service(worked);
      vi.stubGlobal("fetch", plane.handle);
      const agent = await open(storage, { responses: [change(), ...said(answer)] });
      try {
        await remind(agent.harness, "Tidy", telegram);
        await agent.advance(60_000);
        expect(plane.calls).toHaveLength(1);
        expect(sentTexts(agent)).toEqual([message]);
        expect(await lines(agent.harness)).toEqual([
          { answer: await lastAnswer(agent.harness), subject: 'The reminder "Tidy"', line: LINE },
        ]);
        expect(JSON.stringify([agent.sent, await lines(agent.harness)])).not.toContain(SECRET_TEXT);
        expect((await agent.harness.snapshot(Proactive, ctx))?.lastRun?.outcome).toBe("sent");
        expect(await noted(agent.harness)).toEqual([]);
      } finally {
        await agent.close();
      }
    }),
  );

  it("stays quiet when it only read, and when its change was turned away", () =>
    inObject(async (storage) => {
      const plane = service(worked, status(403));
      vi.stubGlobal("fetch", plane.handle);
      const agent = await open(storage, {
        responses: [change("list"), ...said("NO_SEND"), change(), ...said("NO_SEND")],
      });
      try {
        await remind(agent.harness, "Look", telegram);
        await agent.advance(60_000);
        expect(plane.calls).toHaveLength(1);
        expect(agent.sent).toEqual([]);
        await remind(agent.harness, "Try", telegram);
        await agent.advance(60_000);
        expect(plane.calls).toHaveLength(2);
        // The failed tool is told, as before; that something changed is not.
        expect(sentTexts(agent)).toEqual([
          expect.stringMatching(/^The reminder "Try" hit a failed tool \(plug_call\): /),
        ]);
        expect(sentTexts(agent)[0]).not.toMatch(/changed/i);
        expect(await lines(agent.harness)).toEqual([]);
        expect(await noted(agent.harness)).toEqual([]);
      } finally {
        await agent.close();
      }
    }));

  it("says that it may have changed something, after the failed tool's notice", () =>
    inObject(async (storage) => {
      vi.stubGlobal("fetch", service(status(500)).handle);
      const agent = await open(storage, { responses: [change(), ...said("NO_SEND")] });
      try {
        await remind(agent.harness, "Tidy", telegram);
        await agent.advance(60_000);
        expect(sentTexts(agent)).toEqual([
          expect.stringMatching(
            /^The reminder "Tidy" hit a failed tool \(plug_call\): [^\n]+\n\nMay have changed: Plane \(workitem_comment: create\)$/,
          ),
        ]);
        expect(await lines(agent.harness)).toMatchObject([{ line: MAYBE }]);
      } finally {
        await agent.close();
      }
    }));

  it("still tells it when a Stop cuts the call off", () =>
    inObject(async (storage) => {
      const { answer, cutOff } = held();
      vi.stubGlobal("fetch", service(answer).handle);
      const agent = await open(storage, { responses: [change()] });
      try {
        await remind(agent.harness, "Tidy", telegram);
        clock.now += 60_000;
        agent.harness.resume();
        await cutOff(async () => (await chatOf(agent.harness)).abort(ctx));
        await agent.settle();
        expect(sentTexts(agent)).toEqual([
          `The reminder "Tidy" couldn't run (aborted).\n\n${MAYBE}`,
        ]);
        expect(await lines(agent.harness)).toEqual([
          { answer: undefined, subject: 'The reminder "Tidy"', line: MAYBE },
        ]);
        expect(await noted(agent.harness)).toEqual([]);
      } finally {
        await agent.close();
      }
    }));

  it("still tells it, once, when a restart cuts the call off", () =>
    inObject(async (storage) => {
      const { answer, cutOff } = held();
      const plane = service(answer);
      vi.stubGlobal("fetch", plane.handle);
      let agent = await open(storage, { responses: [change()] });
      try {
        await remind(agent.harness, "Tidy", telegram);
        clock.now += 60_000;
        agent.harness.resume();
        agent = await cutOff(() => agent.restart(said("NO_SEND")));
        await agent.settle();
        // Not sent again.
        expect(plane.calls).toHaveLength(1);
        expect(sentTexts(agent)).toEqual([expect.stringMatching(/^The reminder "Tidy" /)]);
        expect(sentTexts(agent)[0]!.endsWith(`\n\n${MAYBE}`)).toBe(true);
        expect(await lines(agent.harness)).toMatchObject([{ line: MAYBE }]);
        agent = await agent.restart();
        await agent.settle();
        expect(agent.sent).toEqual([]);
        expect(await lines(agent.harness)).toHaveLength(1);
      } finally {
        await agent.close();
      }
    }));

  it("tells it when the run ends at its round limit, and when the model fails", () =>
    inObject(async (storage) => {
      vi.stubGlobal("fetch", service(worked).handle);
      const broken = fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 broken" });
      const agent = await open(storage, {
        responses: [...Array.from({ length: RUN_ROUND_LIMIT }, () => change()), change(), broken],
      });
      try {
        await remind(agent.harness, "Loop", telegram);
        await agent.advance(60_000);
        expect(sentTexts(agent)).toEqual([
          `The reminder "Loop" stopped after ${RUN_ROUND_LIMIT} rounds.\n\n${LINE} ×${RUN_ROUND_LIMIT}`,
        ]);
        await remind(agent.harness, "Break", telegram);
        await agent.advance(60_000);
        expect(sentTexts(agent)[1]).toMatch(/^The reminder "Break" couldn't run /);
        expect(sentTexts(agent)[1]!.endsWith(`\n\n${LINE}`)).toBe(true);
        // Neither has an answer to go under.
        expect((await lines(agent.harness)).map((entry) => entry.answer)).toEqual([
          undefined,
          undefined,
        ]);
      } finally {
        await agent.close();
      }
    }));

  it("puts the line on the answer it shares with the owner's message, and never on the owner's own turn", () =>
    inObject(async (storage) => {
      const thinking = Promise.withResolvers<void>();
      vi.stubGlobal("fetch", service(worked).handle);
      const hang: FauxResponseStep = () => {
        thinking.resolve();
        return new Promise(() => {});
      };
      const agent = await open(storage, {
        responses: [
          ...said("Hello."),
          change(),
          ...said("Done for you."),
          change("update"),
          hang,
          ...said("NO_SEND"),
        ],
      });
      try {
        await agent.channel.admit(text(1, "Hi"));
        await agent.settle();
        const chat = await boundId(agent.harness);
        await addPlane(agent.harness, chat);
        await agent.channel.admit(text(2, "Add the comment"));
        await agent.settle();
        expect(sentTexts(agent)).toEqual(["Hello.", "Done for you."]);
        expect(await lines(agent.harness, chat)).toEqual([]);

        await remind(agent.harness, "Tidy", telegram, { conversationId: chat });
        clock.now += 60_000;
        agent.harness.resume();
        await thinking.promise;
        await agent.channel.admit(text(3, "And another thing"));
        await agent.settle();
        const shared = "Changed: Plane (workitem_comment: update)";
        expect(sentTexts(agent).slice(2)).toEqual([`${MIXED_FALLBACK}\n\n${shared}`]);
        expect(await lines(agent.harness, chat)).toMatchObject([{ line: shared }]);
      } finally {
        await agent.close();
      }
    }));

  it("tells a repeating reminder's change once each time, also after a restart", () =>
    inObject(async (storage) => {
      vi.stubGlobal("fetch", service(worked).handle);
      let agent = await open(storage, { responses: [change(), ...said("NO_SEND")] });
      try {
        await remind(agent.harness, "Tidy", telegram, { every: { minutes: 60 } });
        await agent.advance(60_000);
        expect(agent.sent).toHaveLength(1);
        agent = await agent.restart([change(), ...said("NO_SEND")]);
        await agent.advance(60 * 60_000);
        expect(sentTexts(agent)).toEqual([`The reminder "Tidy":\n${LINE}`]);
        expect(await lines(agent.harness)).toHaveLength(2);
      } finally {
        await agent.close();
      }
    }));
});

describe("a web reminder's alert", () => {
  /** One web reminder; how many alerts it left, and what its chat got. */
  const run = async (
    watching: boolean,
    responses: readonly FauxResponseStep[],
    answer: Answer,
    during?: (agent: Agent) => Promise<void>,
  ) => {
    let result = { alerts: -1, lines: [] as Awaited<ReturnType<typeof lines>> };
    await inObject(async (storage) => {
      vi.stubGlobal("fetch", service(answer).handle);
      const agent = await open(storage, { responses, watched: () => watching, push: true });
      try {
        await subscribe(agent.harness);
        await remind(agent.harness, "Tidy", {
          kind: "web",
          conversationId: bot,
        });
        if (during === undefined) await agent.advance(60_000);
        else {
          clock.now += 60_000;
          agent.harness.resume();
          await during(agent);
          await agent.settle();
        }
        expect(agent.sent).toEqual([]);
        result = { alerts: await alerts(agent.harness), lines: await lines(agent.harness) };
      } finally {
        await agent.close();
      }
    });
    return result;
  };
  const failing = () => [
    fauxAssistantMessage([fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" }),
    ...said("NO_SEND"),
  ];

  it("comes for a failed tool even after NO_SEND, only while nobody is looking", async () => {
    expect((await run(false, failing(), worked)).alerts).toBe(1);
    expect((await run(true, failing(), worked)).alerts).toBe(0);
    expect((await run(false, said("NO_SEND"), worked)).alerts).toBe(0);
  });

  it("comes for a change, answered with NO_SEND", async () => {
    const quiet = () => [change(), ...said("NO_SEND")];
    expect(await run(false, quiet(), worked)).toMatchObject({ alerts: 1, lines: [{ line: LINE }] });
    expect(await run(true, quiet(), worked)).toMatchObject({ alerts: 0, lines: [{ line: LINE }] });
  });

  it("comes for one that was stopped after its change, and its chat has the line", async () => {
    const { answer, cutOff } = held();
    const stopped = await run(false, [change()], answer, async (agent) => {
      await cutOff(async () => (await chatOf(agent.harness)).abort(ctx));
    });
    expect(stopped).toEqual({
      alerts: 1,
      lines: [{ answer: undefined, subject: 'The reminder "Tidy"', line: MAYBE }],
    });
    const limit = Array.from({ length: RUN_ROUND_LIMIT }, () => change());
    expect(await run(false, limit, worked)).toMatchObject({
      alerts: 1,
      lines: [{ answer: undefined, line: `${LINE} ×${RUN_ROUND_LIMIT}` }],
    });
  });
});
