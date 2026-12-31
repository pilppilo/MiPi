/**
 * One arm of the bench: MiPi's built Worker in a fresh workerd, a scripted model in this Node process, and a purpose bot
 * reached over the real web socket. Every request the Worker sends out lands in `mock`, which answers only the model
 * provider's address and the bench's own plug servers (`plug-server.ts`), so no network and no key is used. A raw TCP socket would get past it; MiPi opens none here. Times are taken here, outside the Worker: inside it the clock
 * stands still during CPU work.
 */
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createTestHarness } from "wrangler";
import { applyImmutable, type ConversationView } from "../src/agent/pi/shared.ts";
import type { ClientCommand, ServerEvent } from "../src/protocol.ts";
import {
  type BenchCase,
  BOT,
  expectedTurn,
  type Fault,
  PLUG,
  scriptOf,
  type ToolStep,
} from "./cases.ts";
import { workerdCpuMs } from "./cpu.ts";
import { type PlugRequest, PlugServer, TRAP_HOST, wireProblems } from "./plug-server.ts";
import {
  type ChatMessage,
  contextProblem,
  type ModelRequest,
  showsLiveText,
  type StoredTurn,
  textOf,
  TurnEntries,
  turnProblems,
} from "./turn.ts";

export type TurnSample = {
  readonly turn: number;
  readonly status: "ok" | "invalid" | "failed";
  readonly problems: readonly string[];
  /** Milliseconds from sending the question; null: it never happened. */
  readonly ackMs: number | null;
  readonly requestMs: number | null;
  readonly firstTextMs: number | null;
  readonly completeMs: number | null;
  /** From the first model request to the second: the tool call and what MiPi does around it. */
  readonly toolMs: number | null;
  readonly requests: readonly ModelRequest[];
  /** What the case's plug got, as "method status". */
  readonly plugWire: readonly string[];
  readonly socketBytes: number;
  readonly socketFrames: number;
};

const TURN_TIMEOUT_MS = 15_000;

type ChatRequest = {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly { readonly function: { readonly name: string } }[];
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What the model says in one turn: the tool calls of each of its messages, then the answer. */
type Script = {
  readonly steps: readonly (readonly ToolStep[])[];
  readonly answer: string;
  readonly delayMs: number;
};

/** Where a private word must never turn up: everything the model or the owner's browser was sent. */
export type Told = { readonly model: string[]; readonly browser: string[] };

export async function openSession(dist: string, benchCase: BenchCase, fault: Fault) {
  const realFetch = globalThis.fetch;
  let turn = 0;
  /** The pause in the middle of a streamed answer, so its first text can be told from its end. */
  let gapMs = 0;
  let requests: { at: number; request: ModelRequest }[] = [];
  let refused: string[] = [];
  /** Replaces the case's script, for `probe`. */
  let scripted: Script | undefined;
  /** Kept only once `probe` is used: a timed run holds on to nothing it doesn't need. */
  let told: Told | undefined;
  const servers: PlugServer[] = [];
  const trapped: string[] = [];
  /** Every request to an address nobody answers for, over the whole session. `refused` starts again with each turn. */
  const strangers: string[] = [];
  let casePlug: { readonly server: PlugServer; from: number; worked: number } | undefined;

  const mock = async (request: Request): Promise<Response> => {
    const at = performance.now();
    const url = new URL(request.url);
    for (const server of servers) {
      const answer = await server.handle(request);
      if (answer !== undefined) return answer;
    }
    if (url.hostname === TRAP_HOST) trapped.push(JSON.stringify([...request.headers]));
    if (url.hostname !== "opencode.ai" || !url.pathname.endsWith("/chat/completions")) {
      const stranger = `${request.method} ${url.origin}${url.pathname}`;
      refused.push(stranger);
      strangers.push(stranger);
      return new Response("Refused by the bench.", { status: 599 });
    }
    const text = await request.text();
    const body = JSON.parse(text) as ChatRequest;
    told?.model.push(text);
    const usual = scriptOf(benchCase, turn, fault);
    const script: Script = scripted ?? { ...usual, steps: usual.steps.map((step) => [step]) };
    const calls = script.steps[requests.length];
    // The model must read what the plug said in this turn, not only MiPi's word that a call was made.
    const plugSaid = casePlug?.server.worked.slice(casePlug.worked) ?? [];
    const results = body.messages.filter(({ role }) => role === "tool");
    const unread = plugSaid.some(
      (said) => !results.some(({ content }) => textOf(content).includes(said)),
    );
    requests.push({
      at,
      request: {
        model: body.model,
        problem:
          contextProblem(body.messages, turn) ??
          (unread ? "a model request didn't hold the plug's answer" : null),
        toolsOffered: (body.tools ?? []).map((tool) => tool.function.name),
        toolsHash: createHash("sha256")
          .update(JSON.stringify(body.tools ?? []))
          .digest("hex"),
        bytes: Buffer.byteLength(text),
      },
    });
    const call = `call-${turn}-${requests.length}`;
    if (script.delayMs > 0) await sleep(script.delayMs);
    const chunk = (delta: unknown, finish: string | null = null) =>
      `data: ${JSON.stringify({
        id: "bench",
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish === null
          ? {}
          : { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }),
      })}\n\n`;
    const parts =
      calls === undefined
        ? [
            chunk({ role: "assistant", content: "" }),
            ...(script.answer.match(/\S+\s*/g) ?? []).map((word) => chunk({ content: word })),
            chunk({}, "stop"),
          ]
        : [
            chunk({
              role: "assistant",
              content: "",
              tool_calls: calls.map((step, index) => ({
                index,
                id: `${call}-${index}`,
                type: "function",
                function: { name: step.name, arguments: JSON.stringify(step.arguments) },
              })),
            }),
            chunk({}, "tool_calls"),
          ];
    const encoder = new TextEncoder();
    const half = Math.ceil(parts.length / 2);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(parts.slice(0, half).join("")));
        if (gapMs > 0 && calls === undefined) await sleep(gapMs);
        controller.enqueue(encoder.encode(`${parts.slice(half).join("")}data: [DONE]\n\n`));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  };
  // The harness sends the Worker's outbound requests through this process's fetch. Its own go through `realFetch`, so
  // a request to this machine is the Worker's too, and refused.
  globalThis.fetch = (input, init) => mock(new Request(input, init));

  const startedAt = performance.now();
  const vaultKey = randomBytes(32).toString("base64");
  const optionsFor = (build: string) => ({
    root: build,
    workers: [
      {
        configPath: join(build, "wrangler.json"),
        vars: { MIPI_ACCESS_SKIP: "1", MIPI_OWNER: "bench", MIPI_ENV: "bench" },
        secrets: { OPENCODE_API_KEY: "unused", MIPI_VAULT_KEY: vaultKey },
      },
    ],
  });
  const server = createTestHarness(optionsFor(dist));
  let { url } = await server.listen();
  const processStartMs = performance.now() - startedAt;

  // `main` and `mdist` name the session differently, so ask. This starts the Worker, not the agent.
  const askSession = async (): Promise<string> => {
    const answer = await realFetch(new URL("/api/sessions", url), { method: "POST" });
    if (!answer.ok) throw new Error(`POST /api/sessions answered ${answer.status}.`);
    return ((await answer.json()) as { sessionId: string }).sessionId;
  };
  const workerAt = performance.now();
  const sessionId = await askSession();
  const workerStartMs = performance.now() - workerAt;

  const connectAt = performance.now();
  let view: ConversationView | undefined;
  let approvals = 0;
  /** While `probe` answers cards: the owner's yes to each, once. */
  let approve: ((id: string) => void) | undefined;
  let socketBytes = 0;
  let socketFrames = 0;
  let closed: string | undefined;
  type Listener = (event: ServerEvent, at: number) => void;
  const listeners = new Set<Listener>();
  const failures = new Set<(error: Error) => void>();
  /** The web app's socket. Another one takes its place when the build is swapped. */
  const connect = (): WebSocket => {
    const address = new URL(`/api/sessions/${sessionId}`, url);
    address.protocol = "ws:";
    const opened = new WebSocket(address.href);
    opened.addEventListener("message", ({ data }) => {
      const at = performance.now();
      const text = String(data);
      told?.browser.push(text);
      socketBytes += Buffer.byteLength(text);
      socketFrames += 1;
      const event = JSON.parse(text) as ServerEvent;
      if (event.type === "conversation.view") view = event.view;
      if (event.type === "conversation.ops" && view?.conversation.id === event.conversationId)
        view = applyImmutable(view, event.ops);
      if (event.type === "approvals.list") {
        approvals = event.approvals.length;
        for (const { id } of event.approvals) approve?.(id);
      }
      for (const listener of listeners) listener(event, at);
    });
    opened.addEventListener("close", ({ code, reason }) => {
      if (opened !== socket) return;
      closed = `The socket closed (${code} ${reason}).`;
      for (const fail of failures) fail(new Error(closed));
    });
    return opened;
  };
  let socket: WebSocket | undefined = connect();

  /** The first event `read` returns a value for. Listens from the call on, so call it before what causes the event. */
  const next = <T>(
    what: string,
    ms: number,
    read: (event: ServerEvent, at: number) => T | undefined,
  ) =>
    new Promise<T>((resolve, reject) => {
      const end = () => {
        clearTimeout(timer);
        listeners.delete(listener);
        failures.delete(fail);
      };
      const fail = (error: Error) => {
        end();
        reject(error);
      };
      const listener: Listener = (event, at) => {
        const value = read(event, at);
        if (value === undefined) return;
        end();
        resolve(value);
      };
      const timer = setTimeout(() => fail(new Error(`No ${what} within ${ms / 1000} s.`)), ms);
      listeners.add(listener);
      failures.add(fail);
      if (closed !== undefined) fail(new Error(closed));
    });
  const command = (value: ClientCommand & { readonly requestId: string }) => {
    const answer = next(`answer to ${value.type}`, TURN_TIMEOUT_MS, (event, at) =>
      event.type === "command.result" && event.requestId === value.requestId
        ? { event, at }
        : undefined,
    ).then(({ event, at }) => {
      if (!event.ok) throw new Error(`${value.type}: ${event.error.message}`);
      return { event, at };
    });
    socket!.send(JSON.stringify(value));
    return answer;
  };

  const snapshot = await next("first session snapshot", 60_000, (event, at) =>
    event.type === "session.snapshot" ? { session: event.session, at } : undefined,
  );
  const firstSnapshotMs = snapshot.at - connectAt;
  // A bot that is already there means the storage isn't fresh, so this arm doesn't start like the others.
  const startingConversations = snapshot.session.conversations.length;
  const made = await command({ type: "bot.create", requestId: "make", ...BOT });
  const bot = made.event.conversationId;
  if (bot === undefined) throw new Error("bot.create answered without a conversation.");
  const openBot = async (requestId: string): Promise<void> => {
    const shown = next("view of the bot", TURN_TIMEOUT_MS, (event) =>
      event.type === "conversation.view" && event.conversationId === bot ? true : undefined,
    );
    await command({ type: "conversation.open", requestId, conversationId: bot });
    await shown;
  };
  await openBot("open");

  /** Read before the plug: what MiPi's start took, and nothing a case adds. */
  const startCpuMs = workerdCpuMs();

  /** The owner's own requests, as the web app sends them. */
  const owner = async (method: string, path: string, body?: unknown): Promise<Response> =>
    realFetch(new URL(path, url), {
      method,
      redirect: "manual",
      headers: {
        Origin: url.origin,
        "Sec-Fetch-Site": "same-origin",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const must = async <T>(response: Response): Promise<T> => {
    if (!response.ok)
      throw new Error(
        `${new URL(response.url).pathname}: ${response.status} ${await response.text()}`,
      );
    return (await response.json()) as T;
  };

  /** Adds a plug for the bot, its changes allowed, and its key in the Vault. Its tools aren't listed yet. */
  const addPlug = async (name: string, server: PlugServer): Promise<string> => {
    servers.push(server);
    const { auth = { kind: "none" }, host } = server.options;
    let signIn: unknown = { kind: auth.kind };
    if (auth.kind === "key") {
      const { item } = await must<{ item: { id: string } }>(
        await owner("POST", "/api/vault/items", {
          category: "token",
          name: `${name} key`,
          value: auth.key,
          policy: {
            botAccess: "auto",
            bots: [bot],
            hosts: [host],
            methods: ["POST"],
            inject: { header: "Authorization", template: "Bearer {}" },
          },
        }),
      );
      signIn = { kind: "secret", secretId: item.id };
    }
    const plug = await must<{ id: string }>(
      await owner("POST", "/api/plugs", {
        name,
        url: server.url,
        auth: signIn,
        bots: [bot],
        permission: "allow",
      }),
    );
    return plug.id;
  };
  const listPlug = (id: string): Promise<Response> => owner("POST", `/api/plugs/${id}/refresh`);

  let plugConnect: { readonly ms: number; readonly wire: readonly string[] } | undefined;
  if (benchCase.plug !== undefined) {
    const server = new PlugServer(benchCase.plug.server);
    const id = await addPlug(PLUG, server);
    const at = performance.now();
    await must(await listPlug(id));
    plugConnect = { ms: performance.now() - at, wire: server.wire() };
    casePlug = { server, from: server.seen.length, worked: 0 };
  }

  /** Asks `question` and waits until the run is over. */
  const ask = async (question: string) => {
    turn += 1;
    requests = [];
    refused = [];
    socketBytes = 0;
    socketFrames = 0;
    const entries = new TurnEntries(view!.entries.at(-1)?.id ?? 0);
    let ackAt: number | undefined;
    let firstTextAt: number | undefined;
    let completeAt: number | undefined;
    let failure: string | undefined;
    const done = next("finished answer", TURN_TIMEOUT_MS, (event, at) => {
      if (event.type !== "conversation.ops" && event.type !== "conversation.view") return undefined;
      if (event.conversationId !== bot) return undefined;
      entries.add(view!);
      if (firstTextAt === undefined && showsLiveText(view!)) firstTextAt = at;
      return entries.finished ? at : undefined;
    });
    const sentAt = performance.now();
    const acked = command({
      type: "prompt.submit",
      requestId: `turn-${turn}`,
      conversationId: bot,
      content: question,
    }).then(({ at }) => {
      ackAt = at;
    });
    const results = await Promise.allSettled([acked, done]);
    for (const result of results)
      if (result.status === "rejected") failure ??= String((result.reason as Error).message);
    if (results[1].status === "fulfilled") completeAt = results[1].value;
    const since = (at: number | undefined) => (at === undefined ? null : at - sentAt);
    return {
      failure,
      stored: entries.read(),
      times: {
        ackMs: since(ackAt),
        requestMs: since(requests[0]?.at),
        firstTextMs: since(firstTextAt),
        completeMs: since(completeAt),
        toolMs: requests.length < 2 ? null : requests[1]!.at - requests[0]!.at,
      },
    };
  };

  const runTurn = async (options: { readonly gapMs?: number } = {}): Promise<TurnSample> => {
    gapMs = options.gapMs ?? 0;
    const expected = expectedTurn(benchCase, turn + 1);
    const plug = casePlug;
    if (plug !== undefined) {
      if (benchCase.plug?.forgets === true) plug.server.forget();
      plug.from = plug.server.seen.length;
      plug.worked = plug.server.worked.length;
    }
    const { failure, stored, times } = await ask(expected.question);
    const plugSeen: readonly PlugRequest[] = plug?.server.seen.slice(plug.from) ?? [];
    const turnRequests = requests.map(({ request }) => request);
    const problems = [
      ...(failure === undefined ? [] : [failure]),
      ...turnProblems({ stored, requests: turnRequests, approvals, refused }, expected),
      ...(benchCase.plug === undefined ? [] : wireProblems(plugSeen, benchCase.plug.wire)),
    ];
    return {
      turn,
      status: failure !== undefined ? "failed" : problems.length > 0 ? "invalid" : "ok",
      problems,
      ...times,
      requests: turnRequests,
      plugWire: plug?.server.wire(plug.from) ?? [],
      socketBytes,
      socketFrames,
    };
  };

  /**
   * One turn that isn't timed and isn't judged here: the model makes `steps`, one list of calls a message, and the caller
   * reads what came of it. From the first one on, everything the model and the browser are sent is kept in `told`.
   */
  const probe = async (
    steps: readonly (readonly ToolStep[])[],
    options: { readonly approve?: boolean } = {},
  ): Promise<{
    readonly stored: StoredTurn;
    readonly failure: string | undefined;
    readonly toolMs: number | null;
    /** How many cards got the owner's yes. */
    readonly approved: number;
  }> => {
    gapMs = 0;
    scripted = { steps, answer: "Done.", delayMs: 0 };
    const answered = new Set<string>();
    if (options.approve === true)
      approve = (approvalId) => {
        if (answered.has(approvalId)) return;
        answered.add(approvalId);
        // One that isn't taken leaves the card up, and the turn then ends on its own time limit.
        command({
          type: "approval.decide",
          requestId: `approve-${turn}-${answered.size}`,
          approvalId,
          decision: "approve",
        }).catch(() => {});
      };
    try {
      const { stored, failure, times } = await ask(`${turn + 1}: go on`);
      return { stored, failure, toolMs: times.toolMs, approved: answered.size };
    } finally {
      scripted = undefined;
      approve = undefined;
    }
  };

  /** Does `act`, which makes the chat speak up by itself, and waits until it has: what it was told, and what it said. */
  const overhear = async <T>(act: () => Promise<T>): Promise<{ result: T; stored: StoredTurn }> => {
    scripted = { steps: [], answer: "Done.", delayMs: 0 };
    requests = [];
    const entries = new TurnEntries(view!.entries.at(-1)?.id ?? 0);
    try {
      const spoke = next("word in the chat", TURN_TIMEOUT_MS, (event) => {
        if (event.type !== "conversation.ops" && event.type !== "conversation.view")
          return undefined;
        if (event.conversationId !== bot) return undefined;
        entries.add(view!);
        return entries.finished ? true : undefined;
      });
      const [result] = await Promise.all([act(), spoke]);
      return { result, stored: entries.read() };
    } finally {
      scripted = undefined;
    }
  };

  let swaps = 0;
  /** Puts another build on the same stored data, as a deploy does. The owner's page connects again. */
  const swap = async (build: string): Promise<void> => {
    swaps += 1;
    const old = socket;
    socket = undefined;
    old?.close();
    await server.update(optionsFor(build));
    ({ url } = await server.listen());
    view = undefined;
    closed = undefined;
    const snapshot = next("session snapshot after the swap", 60_000, (event) =>
      event.type === "session.snapshot" ? event.session : undefined,
    );
    socket = connect();
    if (!(await snapshot).conversations.some(({ id }) => id === bot))
      throw new Error("The bot is gone: the stored data didn't come along.");
    await openBot(`open-${swaps}`);
  };
  const listen = (): Told => (told ??= { model: [], browser: [] });

  /** The cheapest signed-in request: the Worker names the session and never wakes the agent. */
  const checkSession = async (): Promise<number> => {
    const at = performance.now();
    if ((await askSession()) !== sessionId) throw new Error("The session changed its id.");
    return performance.now() - at;
  };

  const close = async () => {
    socket?.close();
    await server.close();
    globalThis.fetch = realFetch;
  };
  return {
    processStartMs,
    workerStartMs,
    firstSnapshotMs,
    startingConversations,
    startCpuMs,
    plugConnect,
    runTurn,
    checkSession,
    owner,
    addPlug,
    listPlug,
    probe,
    overhear,
    swap,
    listen,
    servers: servers as readonly PlugServer[],
    /** Requests that followed a redirect to a host nobody chose. */
    trapped: trapped as readonly string[],
    strangers: strangers as readonly string[],
    close,
  };
}
