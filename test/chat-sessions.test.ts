/**
 * Chats know their sign-in session (MDIST-8): a signed-out chat can't give a command and isn't told anything, also when
 * closing it fails. The object that keeps the sessions comes later, so these tests answer for it.
 */
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChatSessions,
  CONFIRMED_MS,
  SESSION_HEADER,
  type SessionVerdict,
  sessionTag,
  SIGNED_OUT,
} from "../src/agent/chat-sessions.ts";
import { MipiAgent } from "../src/agent/agent-do.ts";
import { withSpikeToken } from "./spike.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ChatSessions", () => {
  const made = (answer: () => Promise<boolean>, answerMs?: number) => {
    const asked = vi.fn(answer);
    const stopped: Array<[string, SessionVerdict]> = [];
    const sessions = new ChatSessions(
      asked,
      (session, verdict) => stopped.push([session, verdict]),
      answerMs === undefined ? {} : { answerMs },
    );
    return { asked, stopped, sessions };
  };

  it("asks once for updates that wait together, and keeps their order", async () => {
    const answer = Promise.withResolvers<boolean>();
    const { asked, sessions } = made(() => answer.promise);
    const sent: number[] = [];
    const work = sessions.deliver("a", () => sent.push(1));
    expect(sessions.deliver("a", () => sent.push(2))).toBeUndefined();
    expect(sent).toEqual([]);
    answer.resolve(true);
    await work;
    expect(sessions.deliver("a", () => sent.push(3))).toBeUndefined();
    expect(sent).toEqual([1, 2, 3]);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("counts one answer for a second from when it was asked", async () => {
    vi.useFakeTimers();
    const answer = Promise.withResolvers<boolean>();
    const { asked, sessions } = made(() => answer.promise);
    const send = vi.fn();
    const work = sessions.deliver("a", send);
    // A slow answer doesn't make the second longer.
    vi.advanceTimersByTime(600);
    answer.resolve(true);
    await work;
    vi.advanceTimersByTime(CONFIRMED_MS - 601);
    sessions.deliver("a", send);
    expect(asked).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await sessions.deliver("a", send);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("asks at most once a second for each session in a long answer", async () => {
    vi.useFakeTimers();
    const { asked, sessions } = made(async () => true);
    const send = vi.fn();
    // Five minutes of 50 updates a second, to two chats of one session and one of another.
    for (let tick = 0; tick < 5 * 60 * 50; tick++) {
      await Promise.all(["a", "a", "b"].map((session) => sessions.deliver(session, send)));
      vi.advanceTimersByTime(20);
    }
    expect(send).toHaveBeenCalledTimes(45_000);
    expect(asked.mock.calls.length).toBeLessThanOrEqual(2 * 5 * 60);
  });

  it("sends nothing when the session ended, or when sign-in fails or doesn't answer", async () => {
    for (const [answer, verdict] of [
      [async () => false, "ended"],
      [async () => Promise.reject(new Error("down")), "unknown"],
      [() => new Promise<boolean>(() => {}), "unknown"],
    ] as const) {
      const { stopped, sessions } = made(answer, 20);
      const send = vi.fn();
      await sessions.deliver("a", send);
      expect(send).not.toHaveBeenCalled();
      expect(stopped).toEqual([["a", verdict]]);
    }
  });

  it("drops what waits when the session ends, whatever the answer under way says", async () => {
    const answer = Promise.withResolvers<boolean>();
    const { sessions } = made(() => answer.promise);
    const send = vi.fn();
    const work = sessions.deliver("a", send);
    sessions.forget("a");
    answer.resolve(true);
    await work;
    expect(send).not.toHaveBeenCalled();
  });

  it("an answer under way when the session ends doesn't count afterward", async () => {
    const answers = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
    let n = 0;
    const { asked, sessions } = made(() => answers[n++]!.promise);
    const checking = sessions.check("a");
    sessions.forget("a");
    answers[0]!.resolve(true);
    await checking;
    const send = vi.fn();
    const work = sessions.deliver("a", send);
    expect(asked).toHaveBeenCalledTimes(2);
    answers[1]!.resolve(false);
    await work;
    expect(send).not.toHaveBeenCalled();
  });
});

describe("a chat with a session", () => {
  type Frame = { readonly type: string; readonly [key: string]: unknown };
  /** Sessions that count, by agent: what the object of their own will say. */
  const live = new Set<string>();
  let asked = 0;
  const answering = () => {
    asked = 0;
    live.clear();
    vi.spyOn(MipiAgent.prototype, "sessionLive").mockImplementation(async (session) => {
      asked += 1;
      return live.has(session);
    });
  };
  async function open(name: string, session?: string) {
    const stub = env.AGENT.getByName(name);
    const response = await stub.fetch(
      new Request(`https://example.com/api/sessions/${name}`, {
        headers: {
          Upgrade: "websocket",
          ...(session === undefined ? {} : { [SESSION_HEADER]: session }),
        },
      }),
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const frames: Frame[] = [];
    const chat = { stub, socket, frames, closed: undefined as number | undefined };
    socket.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
    socket.addEventListener("close", (event) => (chat.closed = event.code));
    socket.accept();
    return chat;
  }
  const has = (chat: { frames: Frame[] }, type: string) =>
    vi.waitFor(() => expect(chat.frames.map((frame) => frame.type)).toContain(type));
  /** A change that every open chat is told of. */
  const create = (chat: { socket: WebSocket }, name: string) =>
    chat.socket.send(
      JSON.stringify({
        type: "bot.create",
        requestId: crypto.randomUUID(),
        name,
        purpose: "Plans walks",
        profile: "default",
      }),
    );
  const told = (chat: { frames: Frame[] }, name: string) =>
    vi.waitFor(() => expect(JSON.stringify(chat.frames)).toContain(name), { timeout: 5_000 });
  /** Makes closing fail for the sockets of a session, as when the client ignores it. */
  const deafen = (stub: DurableObjectStub<MipiAgent>, session: string) =>
    runInDurableObject(stub, (_instance, state) => {
      for (const socket of state.getWebSockets(sessionTag(session)))
        Object.defineProperty(socket, "close", { value: () => {} });
    });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  /** Two chats of two sessions, both shown to work: a change one makes reaches both. */
  async function pair(name: string) {
    answering();
    live.add("owner").add("lost");
    const owner = await open(name, "owner");
    const lost = await open(name, "lost");
    await has(owner, "conversation.view");
    await has(lost, "conversation.view");
    create(lost, "Trail Guide");
    await Promise.all([told(owner, "Trail Guide"), told(lost, "Trail Guide")]);
    await settle();
    return { owner, lost };
  }
  /** The signed-out chat heard nothing and changed nothing, while the other went on. */
  async function shutOut({ owner, lost }: Awaited<ReturnType<typeof pair>>, before: number) {
    create(lost, "Stolen");
    create(owner, "Kitchen Table");
    await told(owner, "Kitchen Table");
    await settle();
    expect(lost.frames).toHaveLength(before);
    expect(JSON.stringify(owner.frames)).not.toContain("Stolen");
    expect(owner.closed).toBeUndefined();
    owner.socket.close();
  }

  it("opens when the session counts, and gets nothing but a close when it doesn't", async () => {
    answering();
    live.add("good");
    const good = await open("sessions-open", "good");
    await has(good, "conversation.view");
    const bad = await open("sessions-open", "gone");
    await vi.waitFor(() => expect(bad.closed).toBe(SIGNED_OUT));
    expect(bad.frames).toEqual([]);
    expect(good.closed).toBeUndefined();
    good.socket.close();
  });

  it("is never asked about without a session", async () => {
    answering();
    const chat = await open("sessions-none");
    await has(chat, "conversation.view");
    create(chat, "Trail Guide");
    await has(chat, "command.result");
    expect(asked).toBe(0);
    chat.socket.close();
  });

  it("refuses a malformed session, and this build knows none yet", async () => {
    const stub = env.AGENT.getByName("sessions-bad");
    const response = await stub.fetch("https://example.com/api/sessions/x", {
      headers: { Upgrade: "websocket", [SESSION_HEADER]: "no spaces" },
    });
    expect(response.status).toBe(400);
    const chat = await open("sessions-bad", "any");
    await vi.waitFor(() => expect(chat.closed).toBe(SIGNED_OUT));
    expect(chat.frames).toEqual([]);
  });

  it("closing failed: no command is carried out and no update arrives, while another chat goes on", async () => {
    const chats = await pair("sessions-deaf");
    const { lost } = chats;
    await deafen(lost.stub, "lost");
    // Sign-in would still say yes: ending the session has to be enough.
    await lost.stub.endSessions(["lost"]);
    await shutOut(chats, lost.frames.length);
    expect(lost.closed).toBeUndefined();
  });

  it("the agent was never told: updates stop within a second, and commands at once", async () => {
    const chats = await pair("sessions-untold");
    const { lost } = chats;
    await deafen(lost.stub, "lost");
    live.delete("lost");
    await new Promise((resolve) => setTimeout(resolve, CONFIRMED_MS));
    const before = lost.frames.length;
    create(chats.owner, "Book Club");
    await told(chats.owner, "Book Club");
    await settle();
    expect(lost.frames).toHaveLength(before);
    await shutOut(chats, before);
  });

  it("a command right after the session ended isn't carried out, and closes the chat", async () => {
    const { owner, lost } = await pair("sessions-command");
    live.delete("lost");
    create(lost, "Stolen");
    await vi.waitFor(() => expect(lost.closed).toBe(SIGNED_OUT));
    await settle();
    expect(JSON.stringify(owner.frames)).not.toContain("Stolen");
    owner.socket.close();
  });

  it("stays shut out after hibernation, and a live chat goes on", async () => {
    const chats = await pair("sessions-hibernate");
    const { lost } = chats;
    await deafen(lost.stub, "lost");
    await lost.stub.endSessions(["lost"]);
    // Nothing in memory is left, and sign-in would say yes: the mark on the socket alone has to hold.
    await evictDurableObject(lost.stub);
    await shutOut(chats, lost.frames.length);
  });

  it("closes with a code to come back when sign-in can't say", async () => {
    answering();
    vi.mocked(MipiAgent.prototype.sessionLive).mockRejectedValue(new Error("down"));
    const chat = await open("sessions-down", "good");
    await vi.waitFor(() => expect(chat.closed).toBe(1012));
    expect(chat.frames).toEqual([]);
  });
});

it("the Worker drops a session that the client names", async () => {
  const asked = vi.spyOn(MipiAgent.prototype, "sessionLive");
  const { sessionId } = (await (
    await exports.default.fetch(
      withSpikeToken("https://example.com/api/sessions", { method: "POST" }),
    )
  ).json()) as { sessionId: string };
  const response = await exports.default.fetch(
    withSpikeToken(`https://example.com/api/sessions/${sessionId}`, {
      headers: { Upgrade: "websocket", [SESSION_HEADER]: "forged" },
    }),
  );
  expect(response.status).toBe(101);
  const frame = new Promise((resolve) =>
    response.webSocket!.addEventListener("message", resolve, { once: true }),
  );
  response.webSocket!.accept();
  await frame;
  expect(asked).not.toHaveBeenCalled();
  response.webSocket!.close();
});
