// What the latency comparison (`latency.mjs`) and the Cloudflare validation (`validate.mjs`) share: a scripted model
// and a client for MiPi's chat. Made-up data only.
import assert from "node:assert/strict";
import { TurnEntries } from "../../bench/turn.ts";
import { applyImmutable } from "../../src/agent/pi/shared.ts";
import { openChat } from "./chat-client.mjs";

export { model } from "./scripted-model.mjs";

export const cookies = (...answers) =>
  answers
    .flatMap(({ headers }) => headers.getSetCookie().map((line) => line.split(";")[0]))
    .join("; ");
export async function until(what, check, ms = 20_000) {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error(`Not in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** A chat that is open and shows the main bot. `connectedMs` is to the first snapshot. */
export async function openMain(lab, cookie, more = {}) {
  const state = { view: undefined, snapshot: undefined, waiting: new Set() };
  const started = performance.now();
  let connectedMs;
  const socket = await openChat(`${lab.base}/chat`, cookie, {
    ...more,
    onEvent(event) {
      if (event.type === "session.snapshot") {
        connectedMs ??= performance.now() - started;
        state.snapshot = event.session;
      }
      if (event.type === "conversation.view") state.view = event.view;
      if (event.type === "conversation.ops" && state.view?.conversation.id === event.conversationId)
        state.view = applyImmutable(state.view, event.ops);
      for (const listener of state.waiting) listener(event);
    },
  });
  assert.equal(socket.status, 101, "the chat was refused");
  await until("the first snapshot", () => state.snapshot !== undefined);
  let sent = 0;
  /** Sends a command and resolves with the time at which `done` first held. */
  const command = (value, done) => {
    const requestId = `lab-${crypto.randomUUID()}`;
    const from = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No answer to ${value.type}`)), 20_000);
      const listener = (event) => {
        if (event.type === "command.result" && event.requestId === requestId && !event.ok)
          reject(new Error(`${value.type}: ${event.error.message}`));
        if (!done(event, requestId)) return;
        clearTimeout(timer);
        state.waiting.delete(listener);
        resolve(performance.now() - from);
      };
      state.waiting.add(listener);
      socket.send({ ...value, requestId });
    });
  };
  const answered = (event, requestId) =>
    event.type === "command.result" && event.requestId === requestId;
  const id = (
    state.snapshot.conversations.find((one) => one.kind === "main") ??
    state.snapshot.conversations[0]
  ).id;
  await command({ type: "conversation.open", conversationId: id }, answered);
  await until("the view of the chat", () => state.view?.conversation.id === id);
  return {
    socket,
    connectedMs,
    /** The cheapest message: it is answered by the agent and changes nothing. */
    ping: () => command({ type: "conversation.open", conversationId: id }, answered),
    /** From the question to the stored answer. */
    turn() {
      sent += 1;
      const entries = new TurnEntries(state.view.entries.at(-1)?.id ?? 0);
      return command(
        { type: "prompt.submit", conversationId: id, content: `Question ${sent}` },
        () => {
          entries.add(state.view);
          if (!entries.finished) return false;
          assert.equal(entries.read().answer, "A short answer.");
          return true;
        },
      );
    },
  };
}
