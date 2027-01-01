/**
 * What a reminder changed is always told (MIPI-236): the line itself, how a plug call's end is read, and whole runs of
 * MiPi's real harness with the Plugs extension, a faux model and a faked service.
 */
import {
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Harness, ToolExecutionApi } from "@earendil-works/pi-durable";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectProactive,
  MIXED_FALLBACK,
  Proactive,
  RUN_ROUND_LIMIT,
} from "../src/agent/proactive.ts";
import { createBot } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Vault } from "../src/agent/vault.ts";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { RunChanges } from "../src/agent/run-changes.ts";
import { WebPushOutbox } from "../src/doors/web-push/outbox.ts";
import { WebPushSubscriptions } from "../src/doors/web-push/state.ts";
import {
  type ReminderInput,
  ScheduledReminder,
} from "../src/extensions/builtin/reminders/reminder-task.ts";
import { plugsExtension } from "../src/extensions/optional/plugs/index.ts";
import { type McpPost, publicPost, sessionKey } from "../src/extensions/optional/plugs/mcp.ts";
import { forgetSession, mcpRequest } from "../src/extensions/optional/plugs/sdk/mcp-client.ts";
import { PlugsDoc, PlugTools } from "../src/extensions/optional/plugs/state.ts";
import { endingOf, vaultPost } from "../src/extensions/optional/plugs/tools.ts";
import {
  actionOf,
  changeLine,
  changeName,
  changeDetails,
  changesAlone,
  changeTexts,
  failedText,
  readChangeEntry,
  reminderSubject,
  shownSubject,
  tallyChanges,
  subjectNames,
  warningLine,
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
const LINE = "1 change made in Plane";
const MAYBE = "A change in Plane may not have gone through. Check it there.";
/** The same with no answer to go under. */
const alone = (name: string) => `Your reminder "${name}" made 1 change in Plane.`;
const MAYBE_ALONE =
  'Your reminder "Tidy": a change in Plane may not have gone through. Check it there.';
const failedNotice = (name: string, why: string) =>
  `Your reminder "${name}": a request to Plane failed${why}`;
/** What the owner must never read in a message: a tool's name or its action. */
const TOOL_WORDS = /workitem|plug_call|create|update/;
/** An argument that must never be told. */
const SECRET_TEXT = "the words of the comment";

afterEach(() => {
  vi.unstubAllGlobals();
  forgetSession(sessionKey(PLUG));
});

describe("the change line", () => {
  const change = { service: "Plane", tool: "workitem", action: "create" } as const;

  type Made = readonly [service: string, times: number, outcome?: "changed" | "uncertain"];
  const tallies = (...all: Made[]) =>
    all.map(([service, times, outcome = "changed"], index) => ({
      service,
      tool: `t${index}`,
      outcome,
      times,
    }));
  const UNSURE = "uncertain" as const;

  it.each<[string, Made[], string]>([
    ["one", [["Plane", 1]], "1 change made in Plane"],
    [
      "several, by service",
      [
        ["Plane", 1],
        ["GitHub", 1],
        ["Plane", 2],
      ],
      "3 changes made in Plane, 1 in GitHub",
    ],
    [
      "one uncertain",
      [["Plane", 1, UNSURE]],
      "A change in Plane may not have gone through. Check it there.",
    ],
    [
      "several uncertain",
      [
        ["Plane", 2, UNSURE],
        ["GitHub", 1, UNSURE],
      ],
      "2 changes in Plane and 1 in GitHub may not have gone through. Check them there.",
    ],
    [
      "some of each, the certain first",
      [
        ["Plane", 1, UNSURE],
        ["GitHub", 1],
      ],
      "1 change made in GitHub\nA change in Plane may not have gone through. Check it there.",
    ],
    ["no name to show", [["unnamed", 1]], "1 change made"],
    ["no name to show, uncertain", [["unnamed", 1, UNSURE]], "A change may not have gone through."],
    [
      "one with a name and one without",
      [
        ["unnamed", 1],
        ["Plane", 2],
      ],
      "2 changes made in Plane, 1 elsewhere",
    ],
    [
      "more than three services",
      [
        ["A", 1],
        ["B", 2],
        ["C", 1],
        ["D", 1],
        ["E", 1],
      ],
      "1 change made in A, 2 in B, 1 in C and 2 more services",
    ],
    [
      "four services, uncertain",
      [
        ["A", 1, UNSURE],
        ["B", 1, UNSURE],
        ["C", 1, UNSURE],
        ["D", 1, UNSURE],
      ],
      "1 change in A, 1 in B, 1 in C and 1 more service may not have gone through. Check them there.",
    ],
    ["none", [], ""],
  ])("under an answer: %s", (_name, all, expected) => {
    expect(changeLine(tallies(...all))).toBe(expected);
  });

  it("names whose changes they were when there is no answer to go under", () => {
    const text = (subject: string, ...all: Made[]) =>
      changesAlone({ subject, changes: tallies(...all) });
    const tidy = 'The reminder "Tidy the board"';
    expect(text(tidy, ["Plane", 1])).toBe('Your reminder "Tidy the board" made 1 change in Plane.');
    expect(text(tidy, ["Plane", 1, UNSURE])).toBe(
      'Your reminder "Tidy the board": a change in Plane may not have gone through. Check it there.',
    );
    expect(text(tidy, ["Plane", 2, UNSURE])).toBe(
      'Your reminder "Tidy the board": 2 changes in Plane may not have gone through. Check them there.',
    );
    expect(text(tidy, ["Plane", 1], ["GitHub", 1, UNSURE])).toBe(
      'Your reminder "Tidy the board" made 1 change in Plane.\nA change in GitHub may not have gone through. Check it there.',
    );
    expect(text("The sign-in to Cloud", ["Plane", 1])).toBe(
      "The sign-in to Cloud made 1 change in Plane.",
    );
    expect(text('The reminder "A", The reminder "B"', ["Plane", 1])).toBe(
      'Your reminder "A", your reminder "B" made 1 change in Plane.',
    );
  });

  it("says what failed, and whose work it was", () => {
    const failures = ["A request to Plane failed.", "Web fetch didn't work: HTTP 503."];
    expect(failedText('The reminder "Tidy"', failures)).toBe(
      `Your reminder "Tidy": a request to Plane failed.\nWeb fetch didn't work: HTTP 503.`,
    );
    expect(failedText("The sign-in to Cloud", failures.slice(0, 1))).toBe(
      "The sign-in to Cloud: a request to Plane failed.",
    );
  });

  it("says under an answer only what may not have gone through (MIPI-241)", () => {
    expect(warningLine(tallies(["Plane", 3]))).toBe("");
    expect(warningLine(tallies(["Plane", 3], ["GitHub", 1, UNSURE]))).toBe(
      "A change in GitHub may not have gone through. Check it there.",
    );
  });

  it('gives the web chat each text by itself, and says "this" only of a run\'s one change', () => {
    expect(changeTexts(tallies(["Plane", 1]))).toEqual({ made: "1 change made in Plane" });
    expect(changeTexts(tallies(["Plane", 1, UNSURE]))).toEqual({
      maybe: "This change may not have gone through. Check it in Plane.",
    });
    expect(changeTexts(tallies(["unnamed", 1, UNSURE]))).toEqual({
      maybe: "This change may not have gone through.",
    });
    expect(changeTexts(tallies(["Plane", 1], ["Plane", 1, UNSURE]))).toEqual({
      made: "1 change made in Plane",
      maybe: "A change in Plane may not have gone through. Check it there.",
    });
    expect(changeTexts(tallies(["Plane", 2, UNSURE])).maybe).toBe(
      "2 changes in Plane may not have gone through. Check them there.",
    );
  });

  it("lists each kind of change in the details", () => {
    expect(
      changeDetails([
        { ...change, action: "update", outcome: "changed", times: 3 },
        { service: "GitHub", tool: "issue_write", action: "create", outcome: "changed", times: 1 },
        { ...change, action: "close", outcome: "uncertain", times: 1 },
        { service: "unnamed", tool: "go", outcome: "changed", times: 1 },
      ]),
    ).toEqual([
      "Plane · workitem: update ×3 · done",
      "GitHub · issue_write: create · done",
      "Plane · workitem: close · may not have gone through",
      "go · done",
    ]);
  });

  it("cuts a long reminder's name between characters", () => {
    const name = shownSubject(reminderSubject("🚀".repeat(70)));
    expect(name).toBe(`Your reminder "${"🚀".repeat(59)}…"`);
  });

  it("takes the names out of a stored subject", () => {
    expect(subjectNames('The reminder "Say "hi""')).toBe('Say "hi"');
    expect(subjectNames('The reminder "A", The reminder "B"')).toBe("A, B");
    expect(subjectNames("The sign-in to Cloud")).toBe("The sign-in to Cloud");
    expect(subjectNames('The reminder "A", The sign-in to Cloud')).toBe("A, The sign-in to Cloud");
    expect(subjectNames('The sign-in to Cloud, The reminder "A"')).toBe("The sign-in to Cloud, A");
  });

  it("counts the same change once, and keeps certain and uncertain ones apart", () => {
    const made = { ...change, outcome: "changed" as const };
    const maybe = { ...change, outcome: "uncertain" as const };
    expect(tallyChanges([made, made, maybe])).toEqual([
      { ...made, times: 2 },
      { ...maybe, times: 1 },
    ]);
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
    // Nothing a chat app would turn into a link or a bot command.
    expect(changeName("a\n[b](https://x.example/p) *c*")).toBe("a b https x·example/p c");
    expect(changeName("evil.example.com")).toBe("evil·example·com");
    expect(changeName("/stop //x")).toBe("stop x");
    expect(changeName("🚀")).toBe("unnamed");
    expect(changeName("service:action")).toBe("service:action");
    expect(changeName("repos/create_issue")).toBe("repos/create_issue");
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
    for (const times of [0, -1, 1.5, Number.NaN]) {
      expect(readChangeEntry({ subject: "S", changes: [{ ...changes[0], times }] })).toBe(
        undefined,
      );
    }
  });

  it("tells the model to say what it did, and promises no note of MiPi's, on the reminder's own message", () => {
    expect(formatReminder({ id: "r", instruction: "Tidy" }, "now")).toContain(
      "Never answer NO_SEND after a change.",
    );
    expect(formatReminder({ id: "r", instruction: "Tidy" }, "now")).not.toContain("MiPi adds");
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
const redirectedResult =
  (code: number): Answer =>
  (id) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }), {
      status: code,
      headers: { Location: "https://plane.example.com/done", "Content-Type": "application/json" },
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
  type Handle = ReturnType<typeof service>["handle"];
  type Path = (handle: Handle, botAccess?: "auto" | "approve") => Promise<McpPost>;
  const throughPublic: Path = async (handle) =>
    publicPost(PLUG.url, [], handle as unknown as typeof fetch);

  const BOT = 7;
  /** The Vault's own request, as `plug_call` sends a signed-in plug's: its policy, its audit and its redirect rules. */
  const throughVault =
    (sql: SqlStorage): Path =>
    async (handle, botAccess = "auto") => {
      const vault = new Vault(sql, { fetch: (request) => handle(request) });
      await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
      const saved = await vault.saveBotSecret({
        name: `Key ${Math.random()}`,
        category: "token",
        value: "plane-api-key-0123456789abcdef",
        policy: {
          botAccess,
          bots: [BOT],
          hosts: ["plane.example.com"],
          methods: ["POST"],
          paths: ["/mcp"],
          inject: { header: "X-Api-Key", template: "{}" },
        },
      });
      if (!saved.ok) throw new Error(saved.reason);
      const registry = composeMipi({ vault: () => vault }).options.registry.snapshot();
      return vaultPost(
        { registry } as unknown as ToolExecutionApi,
        saved.id,
        PLUG.url,
        true,
        false,
        false,
        {
          conversationId: BOT,
          botId: BOT,
          tool: "plug_call:Plane/workitem",
          facts: {
            untrustedRun: false,
            nonOwnerInput: false,
            externalInput: false,
            externalSources: [],
            automated: true,
            privateOrigins: [],
          },
        },
      );
    };
  /** Runs `test` on both paths, the Vault's over a real object's SQLite. */
  const onBothPaths = (test: (path: Path) => Promise<void>): Promise<void> =>
    runInDurableObject(
      env.AGENT.getByName(`plug-paths-${Math.random()}`),
      async (_instance, state) => {
        await state.blockConcurrencyWhile(async () => {});
        await test(throughPublic);
        await test(throughVault(state.storage.sql));
      },
    );

  const request = async (post: McpPost, told: string[] = []) => {
    const outcome = await mcpRequest(
      "k",
      "https://mcp.example/mcp",
      post,
      "tools/call",
      {},
      {},
      undefined,
      {
        sending: async () => void told.push("sending"),
        turnedAway: async () => void told.push("turned away"),
      },
    );
    return { ending: endingOf(outcome), told, outcome };
  };
  const ended = async (post: McpPost) => {
    forgetSession("k");
    const { ending, told } = await request(post);
    return { ending, told };
  };

  it.each<[string, Answer, "changed" | "uncertain" | "none"]>([
    ["it worked", worked, "changed"],
    ["the tool says it failed", failedTool, "none"],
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
    ["302 with a result in its body", redirectedResult(302), "uncertain"],
    ["307 with a result in its body", redirectedResult(307), "uncertain"],
    ["an unreadable answer", status(200), "uncertain"],
    ["a lost connection", lost, "uncertain"],
  ])("%s, on the public and the Vault path", (_name, answer, expected) =>
    onBothPaths(async (path) => {
      expect(await ended(await path(service(answer).handle))).toEqual({
        ending: expected,
        told: ["sending"],
      });
    }),
  );

  it("says that a redirect wasn't followed, in the same words on both paths", () =>
    onBothPaths(async (path) => {
      forgetSession("k");
      const { outcome } = await request(await path(service(redirectedResult(302)).handle));
      expect(outcome).toMatchObject({
        kind: "refused",
        reason: "the server answered with a redirect, which MiPi doesn't follow",
      });
    }));

  it("counts a handshake that failed as never sent", () =>
    onBothPaths(async (path) => {
      for (const answer of [lost, status(500), status(302, { Location: "https://x.example" })]) {
        expect(await ended(await path(async () => answer(1)))).toEqual({
          ending: "none",
          told: [],
        });
      }
    }));

  it("takes the note back when the server forgot the session, before it shakes hands again", () =>
    onBothPaths(async (path) => {
      forgetSession("k");
      const told: string[] = [];
      let calls = 0;
      const handle: Handle = async (input, init) => {
        const sent = new Request(input as RequestInfo, init);
        const { id, method } = (await sent.json()) as { id?: number; method: string };
        if (method === "initialize") {
          told.push("handshake");
          return rpc(id, { result: { protocolVersion: "2025-06-18" } }, { "Mcp-Session-Id": "s" });
        }
        if (method !== "tools/call") return new Response(null, { status: 202 });
        return (calls += 1) === 1 ? new Response("gone", { status: 404 }) : worked(id);
      };
      expect((await request(await path(handle), told)).ending).toBe("changed");
      expect(told).toEqual(["handshake", "sending", "turned away", "handshake", "sending"]);
    }));

  it("isn't noted while the Vault asks, also on a session that is open already", () =>
    runInDurableObject(env.AGENT.getByName("plug-asks"), async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      forgetSession("k");
      const plane = service(worked);
      await request(await throughPublic(plane.handle));
      const asks = await throughVault(state.storage.sql)(plane.handle, "approve");
      const { ending, told, outcome } = await request(asks);
      expect(outcome.kind).toBe("ask");
      expect({ ending, told }).toEqual({ ending: "none", told: [] });
      expect(plane.calls).toHaveLength(1);
    }));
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
    ["NO_SEND", "NO_SEND", alone("Tidy")],
    [
      "nothing but thinking",
      "<think>done</think>",
      `Your reminder "Tidy" ran but produced no answer.\n\n${LINE}`,
    ],
    // The bot answered, so what it says of the change is its own (MIPI-241).
    ["an answer", "I added it.", "I added it."],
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
        expect(sentTexts(agent).join()).not.toMatch(TOOL_WORDS);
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
          failedNotice("Try", ": the server refused MiPi's sign-in (403)."),
        ]);
        expect(await lines(agent.harness)).toEqual([]);
        expect(await noted(agent.harness)).toEqual([]);
      } finally {
        await agent.close();
      }
    }));

  it("says that a change may not have gone through, and not that a tool failed too", () =>
    inObject(async (storage) => {
      vi.stubGlobal("fetch", service(status(500)).handle);
      const agent = await open(storage, { responses: [change(), ...said("NO_SEND")] });
      try {
        await remind(agent.harness, "Tidy", telegram);
        await agent.advance(60_000);
        expect(sentTexts(agent)).toEqual([MAYBE_ALONE]);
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
          `Your reminder "Tidy" couldn't run (aborted).\n\n${MAYBE}`,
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
        expect(sentTexts(agent)).toEqual([MAYBE_ALONE]);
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
          `Your reminder "Loop" stopped after ${RUN_ROUND_LIMIT} rounds.\n\n${RUN_ROUND_LIMIT} changes made in Plane`,
        ]);
        await remind(agent.harness, "Break", telegram);
        await agent.advance(60_000);
        expect(sentTexts(agent)[1]).toMatch(/^Your reminder "Break" couldn't run /);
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
        expect(sentTexts(agent).slice(2)).toEqual([`${MIXED_FALLBACK}\n\n${LINE}`]);
        expect(await lines(agent.harness, chat)).toMatchObject([{ line: LINE }]);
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
        expect(sentTexts(agent)).toEqual([alone("Tidy")]);
        expect(await lines(agent.harness)).toHaveLength(2);
      } finally {
        await agent.close();
      }
    }));
});

describe("whose change it was", () => {
  it("follows a plug sign-in's return like a reminder, under its own name", () =>
    inObject(async (storage) => {
      vi.stubGlobal("fetch", service(worked).handle);
      const agent = await open(storage, { responses: [change(), ...said("NO_SEND")] });
      try {
        const chat = await chatOf(agent.harness);
        const label = "The sign-in to Plane";
        await agent.harness.commit(async (tx) => {
          const submissionId = await chat.admit(tx, {
            type: "input",
            requestId: "plug:1",
            content: "[plug sign-in · now]\nPlane is connected.",
            whenBusy: "followUp",
            onAbort: "keep",
          });
          await expectProactive(
            tx,
            {
              submissionId,
              sourceId: "plug:1",
              instruction: label,
              conversationId: chat.id,
              destination: telegram,
              label,
            },
            clock.now,
          );
        }, ctx);
        await agent.settle();
        expect(sentTexts(agent)).toEqual(["The sign-in to Plane made 1 change in Plane."]);
        expect(await lines(agent.harness)).toMatchObject([{ subject: label, line: LINE }]);
      } finally {
        await agent.close();
      }
    }));

  it("goes with the notice of a one-time reminder that then hit a plan limit", () =>
    inObject(async (storage) => {
      vi.stubGlobal("fetch", service(worked).handle);
      const limited = fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: '429 {"error":{"type":"GoUsageLimitError"}}',
      });
      const agent = await open(storage, { responses: [change(), limited] });
      try {
        await remind(agent.harness, "Tidy", telegram);
        await agent.advance(60_000);
        expect(sentTexts(agent)).toEqual([
          expect.stringMatching(
            /^Reminder: Tidy \(sent without MiPi: [^\n]+\n\n1 change made in Plane$/,
          ),
        ]);
      } finally {
        await agent.close();
      }
    }));

  type Destinations = Readonly<Record<string, ReminderInput["destination"]>>;
  /** Notes a change of `took`, and expects every reminder, in one commit: so one settlement finds them all. */
  const noteAndExpect = (
    agent: Agent,
    ids: ReadonlyMap<string, number>,
    took: readonly string[],
    all: Destinations,
    answer?: number,
  ) =>
    agent.harness.commit(async (tx) => {
      (await tx.doc(RunChanges)).changes = [
        {
          call: 1,
          inputs: took.map((name) => ids.get(name)!),
          service: "Plane",
          tool: "workitem_comment",
          action: "create",
          outcome: "changed",
        },
      ];
      for (const [name, destination] of Object.entries(all)) {
        await expectProactive(
          tx,
          {
            submissionId: ids.get(name)!,
            sourceId: `reminder:${name}`,
            instruction: name,
            conversationId: bot,
            destination,
          },
          clock.now,
        );
      }
      if (answer === undefined) return;
      const inputs = [...ids].map(([name, submissionId]) => ({
        submissionId,
        requestId: `sched:${name}`,
      }));
      (await tx.doc(Proactive)).runs = [{ answer, inputs }];
    }, ctx);

  /**
   * Reminders of one chat that end together, without an answer; `took` are those in the run that changed something.
   * What Telegram and the web got, and how many alerts.
   */
  const endTogether = async (took: readonly string[], all: Destinations) => {
    let result = { sent: [] as string[], subjects: [] as string[], alerts: -1 };
    await inObject(async (storage) => {
      let started = Promise.withResolvers<void>();
      const hang: FauxResponseStep = (_context, options) => {
        started.resolve();
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Request interrupted", "AbortError")),
          );
        });
      };
      const agent = await open(storage, {
        responses: Object.keys(all).map(() => hang),
        watched: () => false,
        push: true,
      });
      try {
        await subscribe(agent.harness);
        const chat = await chatOf(agent.harness);
        const ids = new Map<string, number>();
        for (const name of Object.keys(all)) {
          const submission = await chat.submit(
            { type: "input", requestId: `sched:${name}`, content: name },
            ctx,
          );
          ids.set(name, submission.id);
          await started.promise;
          started = Promise.withResolvers<void>();
          await chat.abort(ctx);
          await submission.wait(ctx);
        }
        await noteAndExpect(agent, ids, took, all);
        await agent.settle();
        result = {
          sent: sentTexts(agent),
          subjects: (await lines(agent.harness)).map(({ subject }) => subject),
          alerts: await alerts(agent.harness),
        };
      } finally {
        await agent.close();
      }
    });
    return result;
  };
  const inWeb = () => ({ kind: "web" as const, conversationId: bot });

  /** The same for reminders that share one answer: the first starts the run, the rest are read while it goes on. */
  const shareAnswer = async (reply: string, took: readonly string[], all: Destinations) => {
    let result = { sent: [] as string[], alerts: -1, outcomes: [] as unknown[] };
    await inObject(async (storage) => {
      const started = Promise.withResolvers<void>();
      const hang: FauxResponseStep = () => {
        started.resolve();
        return new Promise(() => {});
      };
      const agent = await open(storage, {
        responses: [hang, ...said(reply)],
        watched: () => false,
        push: true,
      });
      try {
        await subscribe(agent.harness);
        const chat = await chatOf(agent.harness);
        const ids = new Map<string, number>();
        const waiting = [];
        for (const [index, name] of Object.keys(all).entries()) {
          const submission = await chat.submit(
            {
              type: "input",
              requestId: `sched:${name}`,
              content: name,
              ...(index === 0 ? {} : { whenBusy: "steer" as const }),
            },
            ctx,
          );
          ids.set(name, submission.id);
          waiting.push(submission);
          await started.promise;
        }
        const answers = await Promise.all(waiting.map((submission) => submission.wait(ctx)));
        const answer = await lastAnswer(agent.harness);
        // One run answered them all.
        expect(answers).toMatchObject(answers.map(() => ({ status: "done", answer })));
        await noteAndExpect(agent, ids, took, all, Number(answer));
        await agent.settle();
        result = {
          sent: sentTexts(agent),
          alerts: await alerts(agent.harness),
          outcomes: agent.diag
            .filter(({ kind }) => kind === "proactive.settled")
            .map(({ detail }) => detail?.["outcome"]),
        };
      } finally {
        await agent.close();
      }
    });
    return result;
  };

  it("is never put on a reminder that joined the run after the change", async () => {
    // The change is First's, in the web chat: Second's message on Telegram says nothing of it.
    expect(await shareAnswer("All fine.", ["First"], { First: inWeb(), Second: telegram })).toEqual(
      { sent: ["All fine."], alerts: 1, outcomes: ["sent", "sent"] },
    );
    // The change is First's, on Telegram: Second, quiet in the web chat, stays quiet.
    expect(await shareAnswer("NO_SEND", ["First"], { First: telegram, Second: inWeb() })).toEqual({
      sent: [alone("First")],
      alerts: 0,
      outcomes: ["sent", "quiet"],
    });
  });

  it("is never put on a reminder that only waited behind the run", async () => {
    const result = await endTogether(["First"], { First: inWeb(), Second: telegram });
    expect(result.subjects).toEqual(['The reminder "First"']);
    expect(result.sent).toEqual([expect.stringMatching(/^Your reminder "Second" couldn't run /)]);
    expect(result.sent[0]).not.toContain("change");
    expect(result.alerts).toBe(1);
  });

  it("alerts once for a run, and not for a reminder that only waited", async () => {
    expect(await endTogether(["First", "Second"], { First: inWeb(), Second: inWeb() })).toEqual({
      sent: [],
      subjects: ['The reminder "First", The reminder "Second"'],
      alerts: 1,
    });
    expect(await endTogether(["First"], { First: inWeb(), Second: inWeb() })).toEqual({
      sent: [],
      subjects: ['The reminder "First"'],
      alerts: 1,
    });
  });
});

describe("a call that fails without being marked (MIPI-239)", () => {
  /** As Plane's server refuses a call: ordinary text, and `isError: false`. */
  const refused: Answer = (id) =>
    rpc(id, {
      result: {
        isError: false,
        content: [{ type: "text", text: "Error: action 'create' requires: workitem_id." }],
      },
    });
  const calls = (...all: Record<string, string>[]): FauxResponseStep =>
    fauxAssistantMessage(
      all.map((args) =>
        fauxToolCall("plug_call", { plug: "Plane", tool: "workitem_comment", arguments: args }),
      ),
      { stopReason: "toolUse" },
    );
  /** The same reminder on Telegram, and in the web chat with nobody looking. */
  const run = async (responses: () => readonly FauxResponseStep[], ...answers: Answer[]) => {
    const result = { sent: [] as string[], lines: [] as string[], alerts: -1, failed: 0 };
    for (const door of ["telegram", "web"] as const) {
      await inObject(async (storage) => {
        vi.stubGlobal("fetch", service(...answers).handle);
        const agent = await open(storage, {
          responses: responses(),
          watched: () => false,
          push: true,
        });
        try {
          await subscribe(agent.harness);
          await remind(
            agent.harness,
            "Tidy",
            door === "web" ? { kind: "web", conversationId: bot } : telegram,
          );
          await agent.advance(60_000);
          if (door === "web") {
            result.alerts = await alerts(agent.harness);
            result.lines = (await lines(agent.harness)).map(({ line }) => line);
          } else {
            result.sent = sentTexts(agent);
            result.failed = (await transcript(agent.harness)).filter((entry) => {
              const message = entry.model?.[0];
              return message?.role === "toolResult" && message.isError;
            }).length;
          }
          expect((await agent.harness.snapshot(Proactive, ctx))?.toolErrors).toEqual([]);
        } finally {
          await agent.close();
        }
      });
    }
    return result;
  };
  const notice = failedNotice("Tidy", `. Plane said: "action 'create' requires: workitem_id".`);

  it("says nothing under the answer of a change refused and then done right, with no failed-tool notice", async () => {
    expect(
      await run(
        () => [
          calls({ action: "create" }),
          calls({ action: "create", workitem_id: "W" }),
          ...said("Added it."),
        ],
        refused,
        worked,
      ),
    ).toEqual({ sent: ["Added it."], lines: [LINE], alerts: 1, failed: 1 });
  });

  it("reports a refused change that was never put right as a failure, with no line", async () => {
    const result = await run(() => [calls({ action: "create" }), ...said("NO_SEND")], refused);
    expect(result).toEqual({ sent: [notice], lines: [], alerts: 1, failed: 1 });
  });

  it("says both when one change was made and another was refused", async () => {
    const result = await run(
      () => [
        calls({ action: "create", id: "A" }, { action: "create", id: "B" }),
        ...said("NO_SEND"),
      ],
      worked,
      refused,
    );
    expect(result.sent).toEqual([`${notice}\n\n${LINE}`]);
  });

  it("tells an answer's reader only of the change that may not have gone through", async () => {
    const both = () => [
      calls({ action: "create", id: "A" }),
      calls({ action: "create", id: "B" }),
      ...said("I tried both."),
    ];
    // Once, though another call of the same tool and action worked.
    expect((await run(both, worked, status(500))).sent).toEqual([`I tried both.\n\n${MAYBE}`]);
    // One refused beside it is a failure of its own.
    const three = () => [
      calls({ action: "create", id: "A" }),
      calls({ action: "create", id: "B" }),
      calls({ action: "create", id: "C" }),
      ...said("NO_SEND"),
    ];
    expect((await run(three, worked, status(500), refused)).sent).toEqual([
      `${notice}\n\n${LINE}\n${MAYBE}`,
    ]);
    // Put right by a later call, it still may have gone through twice; the one refused is told too.
    const fixed = () => [
      calls({ action: "create", id: "A" }),
      calls({ action: "create", id: "A" }),
      calls({ action: "create", id: "B" }),
      ...said("NO_SEND"),
    ];
    expect((await run(fixed, status(500), worked, refused)).sent).toEqual([
      `${notice}\n\n${LINE}\n${MAYBE}`,
    ]);
  });

  it.each([PLUG.id, "plane"])(
    "tells it once, by its name, when the bot called the plug %s",
    async (plug) => {
      const call = () => [
        fauxAssistantMessage(
          [
            fauxToolCall("plug_call", {
              plug,
              tool: "workitem_comment",
              arguments: { action: "create" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        ...said("NO_SEND"),
      ];
      expect((await run(call, status(500))).sent).toEqual([MAYBE_ALONE]);
      expect((await run(call, status(403))).sent).toEqual([
        failedNotice("Tidy", ": the server refused MiPi's sign-in (403)."),
      ]);
    },
  );

  it("goes before the bot's own answer, and isn't said for a change that may not have gone through", async () => {
    const tried = () => [calls({ action: "create" }), ...said("I tried.")];
    expect((await run(tried, refused)).sent).toEqual([`${notice}\n\nI tried.`]);
    expect((await run(tried, status(500))).sent).toEqual([`I tried.\n\n${MAYBE}`]);
  });

  it("stays quiet about a read refused and then done right", async () => {
    expect(
      await run(
        () => [calls({ action: "list" }), calls({ action: "list", id: "W" }), ...said("NO_SEND")],
        refused,
        worked,
      ),
    ).toEqual({ sent: [], lines: [], alerts: 0, failed: 1 });
  });

  it.each<[string, () => FauxResponseStep[], Answer[]]>([
    ["never read", () => [calls({ action: "list" })], [refused]],
    [
      "followed by a read of something else",
      () => [calls({ action: "list", id: "A" }), calls({ action: "list", id: "B" })],
      [refused, worked],
    ],
    [
      "beside one that worked",
      () => [calls({ action: "list" }, { action: "list", id: "B" })],
      [refused, worked],
    ],
    [
      "put right, and then refused again",
      () => [calls({ action: "list" }), calls({ action: "list" }), calls({ action: "list" })],
      [refused, worked, refused],
    ],
  ])("reports a read that was %s, also after NO_SEND", async (_name, rounds, answers) => {
    expect(await run(() => [...rounds(), ...said("NO_SEND")], ...answers)).toMatchObject({
      sent: [notice],
      lines: [],
      alerts: 1,
    });
  });

  it("goes by the same rule in work done for another bot", async () => {
    for (const [answers, outcome] of [
      [[refused, worked], "sent"],
      [[refused], "failed"],
    ] as const) {
      await inObject(async (storage) => {
        vi.stubGlobal("fetch", service(...answers).handle);
        const agent = await open(storage, {
          responses: [
            calls({ action: "list" }),
            ...(answers.length === 2 ? [calls({ action: "list", id: "W" })] : []),
            ...said("All read."),
          ],
        });
        try {
          const chat = await chatOf(agent.harness);
          const parent = (await agent.harness.root(ctx)).id;
          await agent.harness.commit(async (tx) => {
            const requestId = `bot:${parent}:call`;
            const submissionId = await chat.admit(tx, {
              type: "input",
              requestId,
              content: "Read the list.",
              whenBusy: "followUp",
              onAbort: "keep",
            });
            await expectProactive(
              tx,
              {
                submissionId,
                sourceId: requestId,
                instruction: "Read the list.",
                conversationId: chat.id,
                destination: { kind: BOT_REPLY_KIND, conversationId: parent, name: "MiPi", hop: 1 },
              },
              clock.now,
            );
          }, ctx);
          await agent.harness.waitForIdle(ctx);
          await agent.channel.recover();
          expect(
            agent.diag.find(({ kind, detail }) => {
              return kind === "proactive.settled" && detail?.["origin"] === "bot";
            })?.detail,
          ).toMatchObject({ outcome });
          // What the bot that asked reads.
          await agent.harness.waitForIdle(ctx);
          const read = JSON.stringify(await transcript(agent.harness, parent));
          expect(read).toContain("All read.");
          expect(read.includes("The bot hit a failed tool (plug_call)")).toBe(outcome === "failed");
        } finally {
          await agent.close();
        }
      });
    }
  });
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
      lines: [{ answer: undefined, line: `${RUN_ROUND_LIMIT} changes made in Plane` }],
    });
  });
});
