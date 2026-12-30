/**
 * One arm of the lab: MiPi's built Worker in a fresh workerd process, a scripted provider in this Node process, and a
 * purpose bot reached over the real web socket. No network, no real key: every outbound request the Worker makes lands
 * in `mock`, which refuses any host but the provider's.
 */
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type Fault = "none" | "delay" | "extra-request" | "missing-output" | "wrong-answer";
export type Arm = { readonly repo: string; readonly dist: string; readonly fault: Fault; readonly delayMs: number; readonly gapMs?: number };
export type Turn = {
  readonly ackMs: number; readonly providerMs: number; readonly firstTokenMs: number | null; readonly completeMs: number;
  readonly modelRequests: number; readonly requestBytes: number; readonly socketBytes: number; readonly socketFrames: number;
  readonly answerOk: boolean; readonly toolCalls: number; readonly toolsOffered: number; readonly status: "ok" | "failed"; readonly error?: string;
};
type Frame = Record<string, any>;

const ANSWER = (n: number) => `Bench answer ${n}: the tomatoes need water on Friday.`;

export async function openArm(arm: Arm) {
  const require = createRequire(join(arm.repo, "package.json"));
  const { createTestHarness } = await import(pathToFileURL(require.resolve("wrangler")).href);
  if (process.env.OPENCODE_API_KEY) throw new Error("The lab refuses to run with a real OPENCODE_API_KEY set.");
  const real = globalThis.fetch;
  let turn = 0;
  let modelRequests = 0;
  let requestBytes = 0;
  let toolsOffered = 0;
  let providerAt = 0;
  const refused: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return real(input, init);
    if (url.hostname !== "opencode.ai") { refused.push(url.href); return new Response("blocked by the lab", { status: 599 }); }
    if (!url.pathname.endsWith("/chat/completions")) { refused.push(url.href); return Response.json({ data: [] }); }
    const text = await request.text();
    const body = JSON.parse(text);
    providerAt = performance.now();
    modelRequests += 1;
    requestBytes += text.length;
    toolsOffered = body.tools?.length ?? 0;
    if (arm.fault === "delay") await new Promise((r) => setTimeout(r, arm.delayMs));
    const answer = arm.fault === "missing-output" ? "" : arm.fault === "wrong-answer" ? "I don't know." : ANSWER(turn);
    const chunk = (delta: unknown, finish: string | null = null, usage?: unknown) =>
      `data: ${JSON.stringify({ id: "bench", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
    const words = answer.split(/(?<= )/).filter(Boolean);
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
    // The extra-request control: the first answer of a turn is a read-only tool call, so the turn needs a second request.
    const parts = arm.fault === "extra-request" && modelRequests === 1
      ? [chunk({ role: "assistant", content: "", tool_calls: [{ index: 0, id: `call-${turn}`, type: "function", function: { name: "search_history", arguments: JSON.stringify({ query: "tomatoes" }) } }] }), chunk({}, "tool_calls", usage)]
      : [chunk({ role: "assistant", content: "" }), ...words.map((w) => chunk({ content: w })), chunk({}, "stop", usage)];
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ async start(controller) {
      const half = Math.ceil(parts.length / 2);
      controller.enqueue(encoder.encode(parts.slice(0, half).join("")));
      if (arm.gapMs) await new Promise((r) => setTimeout(r, arm.gapMs));
      controller.enqueue(encoder.encode(`${parts.slice(half).join("")}data: [DONE]\n\n`));
      controller.close();
    } }), { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;

  const startedAt = performance.now();
  const server = createTestHarness({ root: arm.dist, workers: [{ configPath: join(arm.dist, "mipi", "wrangler.json"),
    vars: { MIPI_ACCESS_SKIP: "1", MIPI_OWNER: "bench", MIPI_ENV: "bench" },
    secrets: { OPENCODE_API_KEY: "unused", MIPI_VAULT_KEY: randomBytes(32).toString("base64") } }] });
  const { url } = await server.listen();
  const processStartMs = performance.now() - startedAt;

  const connectAt = performance.now();
  const socket = new WebSocket(new URL("/api/sessions/bench", url).href.replace("http", "ws"));
  const frames: Frame[] = [];
  let socketBytes = 0, socketFrames = 0;
  let wake: (() => void) | undefined;
  let onFrame: ((f: Frame) => void) | undefined;
  socket.addEventListener("message", (event) => {
    const data = String(event.data);
    socketBytes += data.length; socketFrames += 1;
    const frame = JSON.parse(data); frames.push(frame); onFrame?.(frame); wake?.();
  });
  const until = async (test: (f: Frame) => boolean, ms = 15_000): Promise<Frame> => {
    const deadline = performance.now() + ms;
    for (let i = 0; ; ) {
      for (; i < frames.length; i++) if (test(frames[i]!)) return frames[i]!;
      const left = deadline - performance.now();
      if (left <= 0) throw new Error(`timed out; last frames: ${frames.slice(-4).map((f) => JSON.stringify(f).slice(0, 200)).join(" | ")}`);
      await new Promise<void>((resolve) => { const t = setTimeout(resolve, left); wake = () => { clearTimeout(t); resolve(); }; });
    }
  };
  const send = (command: Frame) => socket.send(JSON.stringify(command));
  const result = async (id: string) => {
    const f = await until((x) => x.type === "command.result" && x.requestId === id);
    if (!f.ok) throw new Error(JSON.stringify(f.error));
    return f;
  };
  await until((f) => f.type === "session.snapshot", 60_000);
  const firstSnapshotMs = performance.now() - connectAt;
  send({ type: "bot.create", requestId: "make", name: "Garden", purpose: "Look after the garden.", profile: "default" });
  const bot = (await result("make")).conversationId as number;
  send({ type: "conversation.open", requestId: "open", conversationId: bot });
  await until((f) => f.type === "conversation.view" && f.conversationId === bot);

  const oneTurn = async (): Promise<Turn> => {
    turn += 1; modelRequests = 0; requestBytes = 0; frames.length = 0; socketBytes = 0; socketFrames = 0; toolsOffered = 0;
    const id = `turn-${turn}`;
    const want = ANSWER(turn);
    let first: number | null = null; let toolCalls = 0; let text = "";
    const at = performance.now();
    const settled = new Promise<number>((resolve) => {
      onFrame = (f) => {
        if (f.type !== "conversation.ops" || f.conversationId !== bot) return;
        const raw = JSON.stringify(f.ops);
        // The run ended when the final assistant entry (with a stopReason) is stored in the view.
        if (first === null && raw.includes("Bench answer")) first = performance.now() - at;
        toolCalls += (raw.match(/"toolCall"/g) ?? []).length;
        if (/"stopReason":"(stop|error|aborted|length)"/.test(raw) && raw.includes('"entries"')) { text = raw; resolve(performance.now() - at); }
      };
    });
    send({ type: "prompt.submit", requestId: id, conversationId: bot, content: `Bench question ${turn}?` });
    let ackMs = Number.NaN;
    try {
      await result(id); ackMs = performance.now() - at;
      const completeMs = await Promise.race([settled, new Promise<never>((_, no) => setTimeout(() => no(new Error("turn did not finish in 15 s")), 15_000).unref())]);
      return { ackMs, providerMs: providerAt - at, firstTokenMs: first !== null && first < completeMs - 0.5 ? first : null, completeMs, modelRequests, requestBytes, socketBytes, socketFrames, answerOk: text.includes(want), toolCalls, toolsOffered, status: "ok" };
    } catch (error) {
      return { ackMs, providerMs: providerAt - at, firstTokenMs: first, completeMs: Number.NaN, modelRequests, requestBytes, socketBytes, socketFrames, answerOk: false, toolCalls, toolsOffered, status: "failed", error: String(error) };
    } finally { onFrame = undefined; }
  };
  const close = async () => { socket.close(); await server.close(); globalThis.fetch = real; };
  return { processStartMs, firstSnapshotMs, oneTurn, close, refused, frames };
}
