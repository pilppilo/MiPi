/**
 * One arm of the bench: MiPi's built Worker in a fresh workerd, a scripted model in this Node process, and a purpose bot
 * reached over the real web socket. Every request the Worker sends out lands in `mock`, which answers only the model
 * provider's address, so no network and no key is used. Times are taken here, outside the Worker: inside it the clock
 * stands still during CPU work.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createTestHarness } from "wrangler";
import { applyImmutable, type ConversationView } from "../src/agent/pi/shared.ts";
import type { ClientCommand, ServerEvent } from "../src/protocol.ts";
import { type BenchCase, BOT, expectedTurn, type Fault, scriptOf } from "./cases.ts";
import { type ModelRequest, showsLiveText, TurnEntries, turnProblems } from "./turn.ts";

export type TurnSample = {
  readonly turn: number;
  readonly status: "ok" | "invalid" | "failed";
  readonly problems: readonly string[];
  /** Milliseconds from sending the question; null: it never happened. */
  readonly ackMs: number | null;
  readonly requestMs: number | null;
  readonly firstTextMs: number | null;
  readonly completeMs: number | null;
  readonly requests: readonly ModelRequest[];
  readonly socketBytes: number;
  readonly socketFrames: number;
};

const TURN_TIMEOUT_MS = 15_000;
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

type ChatRequest = {
  readonly model: string;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
  readonly tools?: readonly { readonly function: { readonly name: string } }[];
};

const lastQuestion = ({ messages }: ChatRequest): string => {
  const content = messages.findLast(({ role }) => role === "user")?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? content.map((part: { text?: unknown }) => String(part.text ?? "")).join("")
    : "";
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function openSession(dist: string, benchCase: BenchCase, fault: Fault) {
  const realFetch = globalThis.fetch;
  let turn = 0;
  /** The pause in the middle of a streamed answer, so its first text can be told from its end. */
  let gapMs = 0;
  let requests: { at: number; request: ModelRequest }[] = [];
  let refused: string[] = [];

  const mock = async (request: Request): Promise<Response> => {
    const at = performance.now();
    const url = new URL(request.url);
    if (url.hostname !== "opencode.ai" || !url.pathname.endsWith("/chat/completions")) {
      refused.push(`${request.method} ${url.origin}${url.pathname}`);
      return new Response("Refused by the bench.", { status: 599 });
    }
    const text = await request.text();
    const body = JSON.parse(text) as ChatRequest;
    const script = scriptOf(benchCase, turn, fault);
    const step = script.steps[requests.length];
    requests.push({
      at,
      request: {
        question: lastQuestion(body),
        toolsOffered: (body.tools ?? []).map((tool) => tool.function.name),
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
      step === undefined
        ? [
            chunk({ role: "assistant", content: "" }),
            ...(script.answer.match(/\S+\s*/g) ?? []).map((word) => chunk({ content: word })),
            chunk({}, "stop"),
          ]
        : [
            chunk({
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  index: 0,
                  id: call,
                  type: "function",
                  function: { name: step.name, arguments: JSON.stringify(step.arguments) },
                },
              ],
            }),
            chunk({}, "tool_calls"),
          ];
    const encoder = new TextEncoder();
    const half = Math.ceil(parts.length / 2);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(parts.slice(0, half).join("")));
        if (gapMs > 0 && step === undefined) await sleep(gapMs);
        controller.enqueue(encoder.encode(`${parts.slice(half).join("")}data: [DONE]\n\n`));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  };
  // The harness sends the Worker's outbound requests through this process's fetch.
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    return LOCAL.has(new URL(request.url).hostname) ? realFetch(input, init) : mock(request);
  };

  const startedAt = performance.now();
  const server = createTestHarness({
    root: dist,
    workers: [
      {
        configPath: join(dist, "wrangler.json"),
        vars: { MIPI_ACCESS_SKIP: "1", MIPI_OWNER: "bench", MIPI_ENV: "bench" },
        secrets: {
          OPENCODE_API_KEY: "unused",
          MIPI_VAULT_KEY: randomBytes(32).toString("base64"),
        },
      },
    ],
  });
  const { url } = await server.listen();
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
  const address = new URL(`/api/sessions/${sessionId}`, url);
  address.protocol = "ws:";
  const socket = new WebSocket(address.href);
  let view: ConversationView | undefined;
  let approvals = 0;
  let socketBytes = 0;
  let socketFrames = 0;
  let closed: string | undefined;
  type Listener = (event: ServerEvent, at: number) => void;
  const listeners = new Set<Listener>();
  const failures = new Set<(error: Error) => void>();
  socket.addEventListener("message", ({ data }) => {
    const at = performance.now();
    const text = String(data);
    socketBytes += text.length;
    socketFrames += 1;
    const event = JSON.parse(text) as ServerEvent;
    if (event.type === "conversation.view") view = event.view;
    if (event.type === "conversation.ops" && view?.conversation.id === event.conversationId)
      view = applyImmutable(view, event.ops);
    if (event.type === "approvals.list") approvals = event.approvals.length;
    for (const listener of listeners) listener(event, at);
  });
  socket.addEventListener("close", ({ code, reason }) => {
    closed = `The socket closed (${code} ${reason}).`;
    for (const fail of failures) fail(new Error(closed));
  });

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
    socket.send(JSON.stringify(value));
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
  const shown = next("view of the new bot", TURN_TIMEOUT_MS, (event) =>
    event.type === "conversation.view" && event.conversationId === bot ? true : undefined,
  );
  await command({ type: "conversation.open", requestId: "open", conversationId: bot });
  await shown;

  const runTurn = async (options: { readonly gapMs?: number } = {}): Promise<TurnSample> => {
    turn += 1;
    gapMs = options.gapMs ?? 0;
    requests = [];
    refused = [];
    socketBytes = 0;
    socketFrames = 0;
    const expected = expectedTurn(benchCase, turn);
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
      content: expected.question,
    }).then(({ at }) => {
      ackAt = at;
    });
    const results = await Promise.allSettled([acked, done]);
    for (const result of results)
      if (result.status === "rejected") failure ??= String((result.reason as Error).message);
    if (results[1].status === "fulfilled") completeAt = results[1].value;
    const since = (at: number | undefined) => (at === undefined ? null : at - sentAt);
    const turnRequests = requests.map(({ request }) => request);
    const problems = [
      ...(failure === undefined ? [] : [failure]),
      ...turnProblems(
        { stored: entries.read(), requests: turnRequests, approvals, refused },
        expected,
      ),
    ];
    return {
      turn,
      status: failure !== undefined ? "failed" : problems.length > 0 ? "invalid" : "ok",
      problems,
      ackMs: since(ackAt),
      requestMs: since(requests[0]?.at),
      firstTextMs: since(firstTextAt),
      completeMs: since(completeAt),
      requests: turnRequests,
      socketBytes,
      socketFrames,
    };
  };

  /** The cheapest signed-in request: the Worker names the session and never wakes the agent. */
  const checkSession = async (): Promise<number> => {
    const at = performance.now();
    if ((await askSession()) !== sessionId) throw new Error("The session changed its id.");
    return performance.now() - at;
  };

  const close = async () => {
    socket.close();
    await server.close();
    globalThis.fetch = realFetch;
  };
  return {
    processStartMs,
    workerStartMs,
    firstSnapshotMs,
    startingConversations,
    runTurn,
    checkSession,
    close,
  };
}
