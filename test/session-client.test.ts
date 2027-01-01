/**
 * The web session core (COD-245), driven directly: a fake `Transport` and `Platform`, no React and no DOM. What the
 * hook used to do, the client does here, so these are the web client's connection behaviours.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DIAG_CLIENT_MAX,
  diagReducer,
  initialDiagState,
  mergeDiagEvents,
} from "../src/client/session/diag-buffer.ts";
import type { Platform, TimerHandle, Visibility } from "../src/client/session/platform.ts";
import { pendingRows } from "../src/client/session/sending.ts";
import { SessionClient } from "../src/client/session/session-client.ts";
import type {
  Transport,
  TransportEvent,
  TransportRequest,
} from "../src/client/session/transport.ts";
import {
  type ApprovalSummary,
  type BotLook,
  type DiagEvent,
  type DiagHealth,
  parseServerEventEnvelope,
} from "../src/protocol.ts";

/** One fake connection: what the client sent, and a way to play the agent's side. */
class FakeTransport implements Transport {
  readonly request: TransportRequest;
  open = false;
  readonly sent: Record<string, unknown>[] = [];
  readonly closes: { code: number; reason: string }[] = [];
  constructor(request: TransportRequest) {
    this.request = request;
  }
  isOpen(): boolean {
    return this.open;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code: number, reason: string): void {
    this.closes.push({ code, reason });
  }
  emit(event: TransportEvent): void {
    if (event.type === "open") this.open = true;
    if (event.type === "close") this.open = false;
    this.request.onEvent(event);
  }
  connected(): void {
    this.emit({ type: "open" });
  }
  receive(frame: object): void {
    this.emit({ type: "message", data: JSON.stringify(frame) });
  }
  /** A dropped connection, then the transport's own reconnect, if the client still wants one. */
  drop(code = 1006): boolean {
    this.emit({ type: "close", code, reason: "" });
    const again = this.request.shouldReconnect({ code });
    if (again) this.connected();
    return again;
  }
  types(): unknown[] {
    return this.sent.map(({ type }) => type);
  }
  clear(): void {
    this.sent.length = 0;
  }
}

/** A platform with hand-run timers and visibility, and counting ids. */
function fakePlatform() {
  const timers = new Map<number, () => void>();
  const visibilityListeners = new Set<(visibility: Visibility) => void>();
  const errors: unknown[] = [];
  let ids = 0;
  let nextTimer = 1;
  const platform: Platform = {
    visibility: {
      current: () => "visible",
      subscribe(listener) {
        visibilityListeners.add(listener);
        return () => visibilityListeners.delete(listener);
      },
    },
    storage: { get: () => undefined, set: () => {}, remove: () => {} },
    openLink: () => {},
    share: async () => false,
    randomId: () => `id-${++ids}`,
    setTimeout(callback) {
      const handle = nextTimer++;
      timers.set(handle, callback);
      return handle;
    },
    clearTimeout(handle: TimerHandle) {
      timers.delete(handle as number);
    },
    logError: (_message, error) => errors.push(error),
  };
  return {
    platform,
    timers,
    errors,
    visibilityListeners,
    setVisibility: (visibility: Visibility) => {
      for (const listener of visibilityListeners) listener(visibility);
    },
    runTimers: () => {
      const due = [...timers.values()];
      timers.clear();
      for (const callback of due) callback();
    },
  };
}

function setup(options: { initialConversationId?: number } = {}) {
  const host = fakePlatform();
  const transports: FakeTransport[] = [];
  const client = new SessionClient({
    sessionId: "test-session",
    ...options,
    platform: host.platform,
    connect: (request) => {
      const transport = new FakeTransport(request);
      transports.push(transport);
      return transport;
    },
  });
  client.start();
  const transport = transports[0]!;
  return { client, host, transports, transport };
}

const snapshot = (
  capabilities?: readonly string[],
  conversations: object[] = [{ id: 1, kind: "main" }],
) => ({
  type: "session.snapshot",
  session: { conversations, ...(capabilities === undefined ? {} : { capabilities }) },
});

const ALL = ["activity", "approvals", "diagnostics", "usage", "vault"];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the session client's connection", () => {
  it("opens the chat channel for the session's room, and reports the connection", () => {
    const { client, transport } = setup();
    expect(transport.request).toMatchObject({ channel: "chat", room: "test-session" });
    expect(client.getState().session.status).toBe("connecting");
    const seen: string[] = [];
    client.subscribe(() => seen.push(client.getState().session.status));
    transport.connected();
    expect(client.getState().session.status).toBe("connected");
    expect(seen).toContain("connected");
    // The same state object while nothing changes, so a view doesn't re-render.
    const before = client.getState();
    transport.receive({ type: "conversation.created", conversation: { id: 1 } });
    expect(client.getState()).not.toBe(before);
    const after = client.getState();
    transport.receive({ type: "conversation.head", conversationId: 99, latestEntryId: 1 });
    expect(client.getState()).toBe(after);
  });

  it("asks for options when the session opens, and opens the conversation it was asked for", () => {
    const { client, transport } = setup({ initialConversationId: 6 });
    transport.connected();
    transport.receive(
      snapshot(ALL, [
        { id: 1, kind: "main" },
        { id: 6, kind: "bot", name: "Garden" },
      ]),
    );
    expect(transport.sent).toEqual([
      { type: "options.list", requestId: "id-1" },
      { type: "conversation.open", requestId: "id-2", conversationId: 6 },
    ]);
    expect(client.getState().session.activeConversationId).toBe(6);
    // A snapshot later in the same connection (a bot made elsewhere) asks for nothing again.
    transport.clear();
    transport.receive(snapshot(ALL));
    expect(transport.sent).toEqual([]);
  });

  it("replays unacknowledged commands after a reconnect, and settles them on their results", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(ALL));
    transport.clear();
    const accepted = client.submitPrompt(1, "hello");
    expect(transport.sent).toEqual([
      { type: "prompt.submit", requestId: "id-2", conversationId: 1, content: "hello" },
    ]);
    // A second prompt while one is pending is a mistake in the view.
    expect(() => client.submitPrompt(1, "again")).toThrow("already pending");

    expect(transport.drop()).toBe(true);
    expect(client.getState().session.status).toBe("connected");
    transport.clear();
    transport.receive(snapshot(ALL));
    expect(transport.sent.filter(({ type }) => type === "prompt.submit")).toEqual([
      { type: "prompt.submit", requestId: "id-2", conversationId: 1, content: "hello" },
    ]);
    transport.receive({
      type: "command.result",
      command: "prompt.submit",
      requestId: "id-2",
      ok: true,
      conversationId: 1,
      submissionId: 4,
    });
    await expect(accepted).resolves.toBe(true);
  });

  it("retries a Stop under the same request id, and returns the withdrawn messages (MIPI-71)", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot([...ALL, "run.control"]));
    const stopped = client.stopConversation(1);
    const stop = { type: "conversation.stop", requestId: "id-2", conversationId: 1 };
    expect(transport.sent.at(-1)).toEqual(stop);
    transport.drop();
    transport.clear();
    transport.receive(snapshot([...ALL, "run.control"]));
    expect(transport.sent).toContainEqual(stop);
    transport.receive({
      type: "command.result",
      command: "conversation.stop",
      requestId: "id-2",
      ok: true,
      conversationId: 1,
      withdrawn: ["one", "two"],
    });
    await expect(stopped).resolves.toEqual({ ok: true, withdrawn: ["one", "two"] });
  });

  it("never sends run control to an agent without it, not even a waiting command (MIPI-71)", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot([...ALL, "run.control"]));
    const steered = client.steerQueued(1, 7);
    expect(transport.sent.at(-1)).toMatchObject({ type: "queued.steer", submissionId: 7 });
    transport.drop();
    transport.clear();
    // Rolled back meanwhile.
    transport.receive(snapshot(ALL));
    await expect(steered).resolves.toMatchObject({ ok: false });
    await expect(client.stopConversation(1)).resolves.toMatchObject({ ok: false });
    void client.submitPrompt(1, "hello", { mode: "steer" });
    expect(transport.types()).toEqual(["options.list", "prompt.submit"]);
    expect(transport.sent.at(-1)).not.toHaveProperty("mode");
  });

  it("refuses commands while not connected, and drops waiting ones when stopped", async () => {
    const { client, transport } = setup();
    await expect(client.createBot({ name: "x", purpose: "y", profile: "default" })).resolves.toBe(
      false,
    );
    expect(client.getState().session.error).toBe("The session is not connected");
    transport.connected();
    transport.receive(snapshot(ALL));
    const accepted = client.createSideChat("Side");
    client.stop();
    await expect(accepted).resolves.toBe(false);
    expect(transport.closes).toEqual([{ code: 1000, reason: "Session view closed" }]);
    // A close the transport reports after it carries no reconnect.
    transport.emit({ type: "close", code: 1000, reason: "" });
    expect(client.getState().session.status).toBe("connected");
  });

  it("sends a new bot's look only to an agent that keeps one (MIPI-225)", () => {
    const { client, transport } = setup();
    const look: BotLook = { shape: "crest", hue: 17, text: { kind: "initial" } };
    const bot = { name: "Travel", purpose: "Plan trips.", profile: "default" };
    transport.connected();
    transport.receive(snapshot([...ALL, "bot.marks", "bot.avatars"]));
    void client.createBot({ ...bot, look });
    expect(transport.sent.at(-1)).toMatchObject({ type: "bot.create", ...bot, look });
    // An older agent answers after a reconnect, with New bot still open.
    transport.drop();
    transport.receive(snapshot([...ALL, "bot.marks"]));
    void client.createBot({ ...bot, name: "Money", look });
    expect(transport.sent.at(-1)).toMatchObject({ type: "bot.create", name: "Money" });
    expect(transport.sent.at(-1)).not.toHaveProperty("look");
  });

  it("routes only the creation request's refusal to the form and preserves an unclaimed error", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(ALL));
    const form = vi.fn(() => true);
    const declined = client.createBot({ name: "Bot", purpose: "Work", profile: "default" }, form);
    transport.receive({
      type: "command.result",
      command: "bot.create",
      requestId: "id-2",
      ok: false,
      error: { code: "command_failed", message: "That name is taken." },
    });
    await expect(declined).resolves.toBe(false);
    expect(form).toHaveBeenCalledExactlyOnceWith("That name is taken.");
    expect(client.getState().session.error).toBeUndefined();

    const left = vi.fn(() => false);
    const declinedChat = client.createSideChat("Notes", left);
    transport.receive({
      type: "command.result",
      command: "chat.create",
      requestId: "id-3",
      ok: false,
      error: { code: "command_failed", message: "The chat name is taken." },
    });
    await expect(declinedChat).resolves.toBe(false);
    expect(left).toHaveBeenCalledExactlyOnceWith("The chat name is taken.");
    client.clearError("That name is taken.");
    expect(client.getState().session.error).toBe("The chat name is taken.");
  });

  it("fails for good on a protocol error, with the agent's reason, and never reconnects", () => {
    const { client, host, transport } = setup();
    transport.connected();
    transport.receive({ type: "conversation.head", conversationId: 0 });
    expect(host.errors).toHaveLength(1);
    expect(transport.closes).toEqual([{ code: 1002, reason: "Invalid protocol frame" }]);
    expect(transport.drop(1002)).toBe(false);
    expect(client.getState().session).toMatchObject({
      status: "failed",
      error: "Server sent an invalid protocol frame.",
    });

    const binary = setup();
    binary.transport.connected();
    binary.transport.emit({ type: "binary" });
    expect(binary.transport.closes).toEqual([{ code: 1002, reason: "Binary protocol frame" }]);

    const refused = setup();
    refused.transport.connected();
    refused.transport.receive({
      type: "error",
      error: { code: "invalid_command", message: "This build doesn't know that." },
    });
    expect(refused.transport.drop(1000)).toBe(false);
    expect(refused.client.getState().session).toMatchObject({
      status: "failed",
      error: "This build doesn't know that.",
    });
  });

  it("pages a transcript through conversation.entries, and rejects pages in flight on a close", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(ALL));
    transport.receive({
      type: "conversation.view",
      conversationId: 1,
      view: {
        conversation: { id: 1 },
        entries: [
          {
            id: 41,
            conversationId: 1,
            kind: "pi.user",
            model: [{ role: "user", content: "x", timestamp: 1 }],
          },
        ],
        docs: {},
        // Entries before 40 exist but are outside the view's window.
        before: 40,
      },
    });
    transport.clear();
    client.loadEarlier(1);
    await vi.waitFor(() => expect(transport.types()).toContain("conversation.entries"));
    const request = transport.sent.find(({ type }) => type === "conversation.entries")!;
    expect(request).toMatchObject({ conversationId: 1, order: "descending" });
    transport.drop();
    // The transcript reports the closed connection as the session's error.
    await vi.waitFor(() =>
      expect(client.getState().session.error).toBe("The session connection closed"),
    );
  });
});

describe("usage reads (MIPI-82)", () => {
  const readout = (spent: number) => ({
    day: "2026-12-08",
    spent,
    runs: { used: 0, cap: 50 },
    providers: [],
    models: [],
  });
  const answer = (requestId: unknown, spent: number) => ({
    type: "command.result",
    command: "usage.read",
    requestId,
    ok: true,
    usage: readout(spent),
  });
  const refusal = (requestId: unknown) => ({
    type: "command.result",
    command: "usage.read",
    requestId,
    ok: false,
    error: { code: "internal", message: "Usage is busy" },
  });
  const opened = (capabilities: readonly string[] = ["usage"]) => {
    const all = setup();
    all.transport.connected();
    all.transport.receive(snapshot(capabilities));
    return all;
  };

  it("never reads by itself: not on connect, activity, a prompt, visibility or a run failure", () => {
    const { client, host, transport } = opened();
    transport.receive({ type: "session.activity", activity: { tasks: {} } });
    void client.submitPrompt(1, "hello");
    transport.receive({
      type: "command.result",
      command: "prompt.submit",
      requestId: transport.sent.at(-1)!.requestId,
      ok: true,
      conversationId: 1,
      submissionId: 4,
    });
    host.setVisibility("hidden");
    host.setVisibility("visible");
    transport.receive({
      type: "conversation.view",
      conversationId: 1,
      view: { conversation: { id: 1 }, entries: [], docs: { "pi.live": {} } },
    });
    transport.receive({
      type: "conversation.ops",
      conversationId: 1,
      ops: [
        [
          "s",
          ["docs", "pi.live", "runFailure"],
          { taskId: 9, inputs: [3], reason: "model_error", detail: "401 Unauthorized" },
        ],
      ],
    });
    expect(client.getState().session.snapshots[1]?.failure?.taskId).toBe(9);
    transport.drop();
    transport.receive(snapshot(["usage"]));
    expect(transport.types()).toEqual(["options.list", "prompt.submit", "options.list"]);
    expect(host.timers.size).toBe(0);
    // The one listener is presence (MIPI-134), which sends nothing to an agent without it: never a usage read.
    expect(host.visibilityListeners.size).toBe(1);
  });

  it("reads on request, and keeps the last readout and the session's error line on a failure", () => {
    const { client, transport } = opened();
    transport.clear();
    client.refreshUsage();
    expect(transport.sent).toEqual([{ type: "usage.read", requestId: "id-2" }]);
    expect(client.getState()).toMatchObject({ usage: undefined, usageLoading: true });
    transport.receive(answer("id-2", 1));
    expect(client.getState()).toMatchObject({ usage: { spent: 1 }, usageLoading: false });

    client.refreshUsage();
    transport.receive(refusal("id-3"));
    expect(client.getState()).toMatchObject({
      usage: { spent: 1 },
      usageLoading: false,
      usageError: "Usage is busy",
    });
    expect(client.getState().session.error).toBeUndefined();

    client.refreshUsage();
    expect(client.getState()).toMatchObject({ usageLoading: true, usageError: undefined });
    // An answer with no usage in it is a failed read too.
    const { usage: _, ...empty } = answer("id-4", 1);
    transport.receive(empty);
    expect(client.getState()).toMatchObject({
      usage: { spent: 1 },
      usageLoading: false,
      usageError: "The agent sent no usage.",
    });
  });

  it("drops an older read's answer, whichever order they come in", () => {
    const { client, transport } = opened();
    client.refreshUsage();
    client.refreshUsage();
    transport.receive(refusal("id-2"));
    expect(client.getState()).toMatchObject({ usageLoading: true, usageError: undefined });
    transport.receive(answer("id-3", 3));
    transport.receive(answer("id-2", 2));
    expect(client.getState()).toMatchObject({ usage: { spent: 3 }, usageLoading: false });
  });

  it("does nothing while disconnected or on an agent without usage", () => {
    const { client, transport } = setup();
    client.refreshUsage();
    transport.connected();
    transport.receive(snapshot([]));
    transport.clear();
    client.refreshUsage();
    expect(transport.sent).toEqual([]);
    expect(client.getState().usageLoading).toBe(false);
  });

  it("holds a read asked for between a socket's open and its snapshot, as a reconnect's is", () => {
    const { client, transport } = opened();
    transport.drop();
    transport.clear();
    // The view sees "connected" here, before the agent said what it can do.
    client.refreshUsage();
    expect(transport.sent).toEqual([]);
    expect(client.getState().usageLoading).toBe(true);
    transport.receive(snapshot(["usage"]));
    expect(transport.types()).toEqual(["options.list", "usage.read"]);

    // The view left before the snapshot came: nothing is sent. A read in flight still lands.
    client.leaveUsage();
    transport.receive(answer(transport.sent.at(-1)!.requestId, 4));
    expect(client.getState()).toMatchObject({ usage: { spent: 4 }, usageLoading: false });
    transport.drop();
    transport.clear();
    client.refreshUsage();
    client.leaveUsage();
    expect(client.getState().usageLoading).toBe(false);
    transport.receive(snapshot(["usage"]));
    expect(transport.types()).toEqual(["options.list"]);

    // Once only, and never to an agent rolled back to a build without usage.
    transport.drop();
    transport.clear();
    transport.receive(snapshot(["usage"]));
    expect(transport.types()).toEqual(["options.list"]);
    transport.drop();
    transport.clear();
    client.refreshUsage();
    transport.receive(snapshot([]));
    expect(transport.types()).toEqual(["options.list"]);
    expect(client.getState().usageLoading).toBe(false);
  });

  it("stops loading on a close or stop, and forgets the readout when the agent lost usage", () => {
    const { client, transport } = opened();
    client.refreshUsage();
    transport.receive(answer("id-2", 1));
    client.refreshUsage();
    transport.drop();
    expect(client.getState()).toMatchObject({ usage: { spent: 1 }, usageLoading: false });
    transport.receive(snapshot(["usage"]));
    client.refreshUsage();
    transport.receive(refusal(transport.sent.at(-1)!.requestId));
    expect(client.getState().usageError).toBe("Usage is busy");
    transport.drop();
    transport.receive(snapshot([]));
    expect(client.getState()).toMatchObject({ usage: undefined, usageError: undefined });

    const stopped = opened();
    stopped.client.refreshUsage();
    stopped.client.stop();
    expect(stopped.client.getState().usageLoading).toBe(false);
  });
});

describe("what holds MiPi (MIPI-82)", () => {
  const held = (holds?: object) => ({
    type: "session.snapshot",
    session: {
      conversations: [{ id: 1, kind: "main" }],
      ...(holds === undefined ? {} : { holds }),
    },
  });

  it("follows each snapshot, and is forgotten on a disconnect", () => {
    const { client, transport } = setup();
    const holds = () => client.getState().session.holds;
    transport.connected();
    transport.receive(held({ held: "paused" }));
    expect(holds()).toEqual({ held: "paused" });
    const limits = [{ provider: "go", label: "Go", text: "Go's limit is reached" }];
    transport.receive(held({ held: "provider-limit", limits }));
    expect(holds()).toEqual({ held: "provider-limit", limits });
    transport.receive(held());
    expect(holds()).toBeUndefined();

    transport.receive(held({ held: "spend-cap" }));
    transport.emit({ type: "close", code: 1006, reason: "" });
    expect(client.getState().session.status).toBe("connecting");
    expect(holds()).toBeUndefined();
    transport.connected();
    expect(holds()).toBeUndefined();
  });
});

const diagEvent = (id: number, overrides: Partial<DiagEvent> = {}): DiagEvent => ({
  id,
  ts: 1_000 + id,
  level: "info",
  source: "do",
  kind: "test.event",
  outcome: "ok",
  summary: `event ${id}`,
  ...overrides,
});
const health: DiagHealth = { state: "open", overdueSchedules: 0 };

describe("the diagnostic buffer", () => {
  it("keeps one event per id, oldest first, and at most the cap", () => {
    const merged = mergeDiagEvents(
      [diagEvent(3), diagEvent(1)],
      [diagEvent(2), diagEvent(3, { summary: "newer copy" })],
    );
    expect(merged.map(({ id }) => id)).toEqual([1, 2, 3]);
    expect(merged[2]!.summary).toBe("newer copy");
    const many = Array.from({ length: DIAG_CLIENT_MAX + 20 }, (_, index) => diagEvent(index + 1));
    const capped = mergeDiagEvents([], many);
    expect(capped).toHaveLength(DIAG_CLIENT_MAX);
    expect(capped[0]!.id).toBe(21);
    expect(capped.at(-1)!.id).toBe(DIAG_CLIENT_MAX + 20);
  });

  it("adds live events only while subscribed, and keeps what it has when it stops", () => {
    let current = diagReducer(initialDiagState, { type: "event", event: diagEvent(1) });
    expect(current).toBe(initialDiagState);
    current = diagReducer(current, { type: "snapshot", events: [diagEvent(2)], health });
    expect(current).toMatchObject({ subscribed: true, health, error: undefined });
    current = diagReducer(current, { type: "event", event: diagEvent(3) });
    current = diagReducer(current, { type: "event", event: diagEvent(3) });
    expect(current.events.map(({ id }) => id)).toEqual([2, 3]);
    current = diagReducer(current, { type: "stopped" });
    expect(current.subscribed).toBe(false);
    expect(diagReducer(current, { type: "event", event: diagEvent(4) }).events).toHaveLength(2);
    expect(diagReducer(current, { type: "failed", message: "nope" })).toMatchObject({
      subscribed: false,
      error: "nope",
    });
  });
});

describe("the diagnostics live tail", () => {
  it("subscribes, takes the tail, catches up after a reconnect, and unsubscribes", () => {
    const { client, transport } = setup();
    transport.connected();
    // Before a snapshot says the agent has diagnostics (COD-246), nothing is sent: the snapshot subscribes.
    client.subscribeDiag();
    expect(transport.sent).toEqual([]);
    transport.receive(snapshot(["diagnostics"]));
    expect(transport.sent.at(-1)).toMatchObject({ type: "diag.subscribe", limit: 200 });
    const subscribeId = transport.sent.at(-1)!.requestId;

    // An event ahead of the subscription's answer is ignored, and doesn't move the catch-up point past it.
    transport.receive({ type: "diag.event", event: diagEvent(99) });
    expect(client.getState().diag.events).toEqual([]);

    const session = client.getState().session;
    transport.receive({
      type: "command.result",
      command: "diag.subscribe",
      requestId: subscribeId,
      ok: true,
      diag: { events: [diagEvent(4), diagEvent(5)], health },
    });
    transport.receive({ type: "diag.event", event: diagEvent(6) });
    expect(client.getState().diag).toMatchObject({ subscribed: true, health });
    expect(client.getState().diag.events.map(({ id }) => id)).toEqual([4, 5, 6]);
    // Diagnostic frames never touch the session state, so the transcript doesn't re-render for them.
    expect(client.getState().session).toBe(session);

    // A new socket's session: it asks again from the newest event held.
    transport.drop();
    expect(client.getState().diag.subscribed).toBe(false);
    transport.clear();
    transport.receive(snapshot(["diagnostics"]));
    const resubscribe = transport.sent.filter(({ type }) => type === "diag.subscribe");
    expect(resubscribe).toEqual([expect.objectContaining({ after: 6 })]);
    expect(resubscribe[0]).not.toHaveProperty("limit");

    // A catch-up keeps a limit when one is given, and asks for everything since when none is.
    transport.clear();
    client.subscribeDiag({ after: 6, limit: 50 });
    client.subscribeDiag({ after: 6 });
    expect(transport.sent).toEqual([
      expect.objectContaining({ type: "diag.subscribe", after: 6, limit: 50 }),
      expect.not.objectContaining({ limit: expect.anything() }),
    ]);

    transport.clear();
    client.unsubscribeDiag();
    expect(transport.types()).toEqual(["diag.unsubscribe"]);
    expect(client.getState().diag.subscribed).toBe(false);
    // A frame that crossed the unsubscribe is dropped, and the next session doesn't subscribe again.
    transport.receive({ type: "diag.event", event: diagEvent(7) });
    expect(client.getState().diag.events.map(({ id }) => id)).toEqual([4, 5, 6]);
    transport.drop();
    transport.clear();
    transport.receive(snapshot(["diagnostics"]));
    expect(transport.types()).not.toContain("diag.subscribe");
  });
});

// COD-246: version skew never breaks the session.
describe("capabilities and version skew", () => {
  it("ignores frames it doesn't know, and sends no optional request the agent didn't advertise", () => {
    const { client, host, transport } = setup();
    transport.connected();
    // An older agent: no capabilities. Chat opens; usage and diagnostics are never asked for.
    transport.receive(snapshot());
    expect(transport.types()).toEqual(["options.list"]);
    transport.receive({ type: "session.activity", activity: { tasks: {} } });
    client.subscribeDiag();
    client.unsubscribeDiag();
    client.refreshUsage();
    host.setVisibility("visible");
    expect(transport.types()).toEqual(["options.list"]);
    expect(host.timers.size).toBe(0);

    // A newer agent's frames: an event type and a command result this client has never heard of.
    const before = client.getState();
    transport.receive({ type: "approvals.pending", items: [{ id: 1 }] });
    transport.receive({
      type: "command.result",
      command: "approval.resolve",
      requestId: "x",
      ok: true,
    });
    expect(transport.closes).toEqual([]);
    expect(host.errors).toEqual([]);
    expect(client.getState()).toBe(before);
  });

  it("forgets the agent's capabilities when the socket closes, until the next snapshot", () => {
    const { client, host, transport } = setup();
    transport.connected();
    transport.receive(snapshot(["diagnostics", "usage"]));
    expect(client.getState().session.capabilities).toEqual(new Set(["diagnostics", "usage"]));
    // A dropped connection: the next agent may be a rolled-back build.
    transport.drop();
    transport.clear();
    client.subscribeDiag();
    host.setVisibility("visible");
    expect(transport.sent).toEqual([]);
    // The new agent's snapshot decides: it has neither.
    transport.receive(snapshot());
    expect(transport.types()).toEqual(["options.list"]);
    expect(client.getState().session.capabilities.size).toBe(0);
  });
});

describe("approval decisions", () => {
  const approval: ApprovalSummary = {
    id: "23",
    conversationId: 1,
    tool: "remember",
    summary: "Save memory",
    reason: "This turn read a web page.",
    arguments: "{}",
  };
  const list = { type: "approvals.list", approvals: [approval] };

  it("keeps the same state when an empty list arrives with no pending approvals", () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(["approvals"]));

    const initial = client.getState();
    const listener = vi.fn();
    client.subscribe(listener);
    const empty = { ...list, approvals: [] };

    transport.receive(empty);
    expect(client.getState()).toBe(initial);
    expect(listener).not.toHaveBeenCalled();

    transport.receive(list);
    transport.receive(empty);
    expect(client.getState().approvals).toBe(initial.approvals);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("shows the latest list and returns decision results to the card", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(["approvals"]));
    transport.receive(list);
    expect(client.getState().approvals).toEqual([approval]);

    const attempt = client.decideApproval(approval.id, "deny", "  Skip this  ");
    const command = transport.sent.at(-1)!;
    expect(command).toEqual({
      type: "approval.decide",
      requestId: "id-2",
      approvalId: approval.id,
      decision: "deny",
      note: "Skip this",
    });
    transport.receive({
      type: "command.result",
      command: "approval.decide",
      requestId: command.requestId,
      ok: false,
      error: { code: "invalid_command", message: "Already answered" },
    });
    await expect(attempt).resolves.toEqual({ ok: false, message: "Already answered" });
    expect(client.getState().session.error).toBeUndefined();

    const next = client.decideApproval(approval.id, "approve", " ");
    expect(transport.sent.at(-1)).not.toHaveProperty("note");
    expect(transport.sent.at(-1)).not.toHaveProperty("choice");
    transport.receive({
      type: "command.result",
      command: "approval.decide",
      requestId: transport.sent.at(-1)!.requestId,
      ok: true,
    });
    await expect(next).resolves.toEqual({ ok: true });
    transport.receive({ ...list, approvals: [] });
    expect(client.getState().approvals).toEqual([]);
  });

  it.each(["close", "stop", "capability drop"] as const)(
    "clears the list and resolves pending decisions on %s",
    async (exit) => {
      const { client, transport } = setup();
      transport.connected();
      transport.receive(snapshot(["approvals"]));
      transport.receive(list);
      const pending = client.decideApproval(approval.id, "deny");

      if (exit === "stop") client.stop();
      else if (exit === "close") transport.drop();
      else transport.receive(snapshot([]));
      transport.receive(list);

      await expect(pending).resolves.toEqual({
        ok: false,
        message:
          exit === "capability drop"
            ? "This agent does not support approvals."
            : "The connection closed before the agent answered.",
      });
      expect(client.getState().approvals).toEqual([]);
      transport.clear();
      await expect(client.decideApproval(approval.id, "deny")).resolves.toMatchObject({
        ok: false,
      });
      expect(transport.sent).toEqual([]);
    },
  );

  it("ignores approval frames and sends no decisions to older agents", async () => {
    const { client, transport } = setup();
    await expect(client.decideApproval(approval.id, "approve")).resolves.toMatchObject({
      ok: false,
    });
    transport.connected();
    transport.receive(snapshot());
    transport.clear();
    transport.receive(list);
    expect(client.getState().approvals).toEqual([]);
    await expect(client.decideApproval(approval.id, "approve")).resolves.toMatchObject({
      ok: false,
    });
    expect(transport.sent).toEqual([]);
  });
});

describe("models and providers settings (COD-273)", () => {
  const result = (requestId: unknown, command: string, ok = true) =>
    ok
      ? { type: "command.result", command, requestId, ok: true }
      : {
          type: "command.result",
          command,
          requestId,
          ok: false,
          error: { code: "invalid_command", message: "The default model can't be removed" },
        };

  it("sends each settings command and gives its result back to the form, not the error line", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(["models.configure"]));
    transport.clear();

    const ref = { provider: "gateway", modelId: "big/model" };
    const calls = [
      client.updateSettings({ defaultModel: ref, defaultThinkingLevel: "high" }),
      client.saveProvider({ kind: "builtin", id: "anthropic", enabled: true }),
      client.deleteProvider("gateway"),
      client.saveModel({
        kind: "override",
        provider: "opencode-go",
        modelId: "kimi",
        maxTokens: 4_000,
      }),
      client.deleteModel("gateway", "big/model"),
    ];
    expect(transport.sent).toEqual([
      {
        type: "settings.update",
        requestId: "id-2",
        defaultModel: ref,
        defaultThinkingLevel: "high",
      },
      {
        type: "provider.save",
        requestId: "id-3",
        provider: { kind: "builtin", id: "anthropic", enabled: true },
      },
      { type: "provider.delete", requestId: "id-4", providerId: "gateway" },
      {
        type: "model.save",
        requestId: "id-5",
        model: { kind: "override", provider: "opencode-go", modelId: "kimi", maxTokens: 4_000 },
      },
      { type: "model.delete", requestId: "id-6", provider: "gateway", modelId: "big/model" },
    ]);
    // Nothing secret on the socket: no command carries a key field.
    expect(JSON.stringify(transport.sent)).not.toMatch(/apiKey|secret|password/i);

    transport.sent.forEach((command, index) =>
      transport.receive(result(command.requestId, String(command.type), index !== 2)),
    );
    await expect(Promise.all(calls)).resolves.toEqual([
      { ok: true },
      { ok: true },
      { ok: false, message: "The default model can't be removed" },
      { ok: true },
      { ok: true },
    ]);
    expect(client.getState().session.error).toBeUndefined();
  });

  it("saves the daily caps, shows the result's usage, and drops a read that may carry the old caps (MIPI-180)", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(["usage", "models.configure"]));
    transport.clear();
    // An agent that only shows its caps.
    await expect(client.updateDailyCaps({ dailyRunCap: { kind: "default" } })).resolves.toEqual({
      ok: false,
      message: "This agent can't change its daily caps here.",
    });
    expect(transport.sent).toEqual([]);

    transport.receive(snapshot(["usage", "usage.configure"]));
    const readout = (cap: number) => ({
      day: "2026-12-21",
      spent: 0,
      runs: { used: 5, cap },
      providers: [],
      models: [],
    });
    const frame = (command: string, requestId: unknown, cap: number) => ({
      type: "command.result",
      command,
      requestId,
      ok: true,
      usage: readout(cap),
    });
    client.refreshUsage();
    const read = transport.sent.at(-1)!;
    const saving = client.updateDailyCaps({ dailyRunCap: { kind: "value", value: 200 } });
    const save = transport.sent.at(-1)!;
    expect(save).toMatchObject({
      type: "usage.caps.update",
      dailyRunCap: { kind: "value", value: 200 },
    });
    transport.receive(frame("usage.caps.update", save.requestId, 200));
    await expect(saving).resolves.toEqual({ ok: true });
    transport.receive(frame("usage.read", read.requestId, 50));
    expect(client.getState()).toMatchObject({ usage: { runs: { cap: 200 } }, usageLoading: false });

    // Saved, but its readout failed: the page reads again.
    const again = client.updateDailyCaps({ dailySpendCap: { kind: "off" } });
    const second = transport.sent.at(-1)!;
    transport.receive(result(second.requestId, "usage.caps.update", true));
    await expect(again).resolves.toEqual({ ok: true });
    expect(transport.sent.at(-1)).toMatchObject({ type: "usage.read" });

    const refused = client.updateDailyCaps({ dailyRunCap: { kind: "value", value: 1.5 } });
    transport.receive(result(transport.sent.at(-1)!.requestId, "usage.caps.update", false));
    await expect(refused).resolves.toMatchObject({ ok: false });
    expect(client.getState().session.error).toBeUndefined();
  });

  it("refuses the settings commands on an agent without models.configure, and settles them on a close", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot([]));
    transport.clear();
    await expect(client.updateSettings({ compaction: null })).resolves.toEqual({
      ok: false,
      message: "This agent can't change models and providers.",
    });
    expect(transport.sent).toEqual([]);

    transport.receive(snapshot(["models.configure"]));
    const pending = client.deleteProvider("gateway");
    transport.drop();
    await expect(pending).resolves.toEqual({
      ok: false,
      message: "The connection closed before the agent answered.",
    });
  });

  it("configures a conversation's model, effort and compaction, keeping a refusal on the error line too", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot([]));
    transport.clear();
    const change = client.configureConversation(1, {
      model: { provider: "gateway", modelId: "big/model" },
      thinkingLevel: "low",
      compaction: { enabled: false },
    });
    expect(transport.sent).toEqual([
      {
        type: "conversation.configure",
        requestId: "id-2",
        conversationId: 1,
        model: { provider: "gateway", modelId: "big/model" },
        thinkingLevel: "low",
        compaction: { enabled: false },
      },
    ]);
    transport.receive(result("id-2", "conversation.configure", false));
    await expect(change).resolves.toMatchObject({ ok: false });
    expect(client.getState().session.error).toBe("The default model can't be removed");

    // Null goes back to the agent's defaults.
    void client.configureConversation(1, { model: null, thinkingLevel: null });
    expect(transport.sent.at(-1)).toMatchObject({ model: null, thinkingLevel: null });
  });

  it("reports a disconnected or failed settings send to the form alone, leaving nothing waiting", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(["models.configure"]));
    // Not open (a reconnect pending), after the agent said it can configure.
    transport.open = false;
    await expect(client.deleteProvider("gateway")).resolves.toEqual({
      ok: false,
      message: "The session is not connected",
    });
    expect(client.getState().session.error).toBeUndefined();
    // A bot's configure still says so on the error line.
    await expect(client.configureConversation(1, { thinkingLevel: "low" })).resolves.toMatchObject({
      ok: false,
    });
    expect(client.getState().session.error).toBe("The session is not connected");

    transport.open = true;
    transport.send = () => {
      throw new Error("socket closed");
    };
    await expect(
      client.saveModel({ kind: "override", provider: "p", modelId: "m" }),
    ).resolves.toEqual({
      ok: false,
      message: "The connection closed before the agent answered.",
    });
  });
});

describe("page visibility (MIPI-134)", () => {
  it("tells an agent that offers it when the page hides and shows, and an older agent nothing", () => {
    const { host, transport } = setup();
    transport.connected();
    transport.receive(snapshot(ALL));
    host.setVisibility("hidden");
    expect(transport.types()).not.toContain("presence.visible");

    transport.receive(snapshot([...ALL, "presence.visible"]));
    host.setVisibility("hidden");
    host.setVisibility("visible");
    expect(transport.sent.filter(({ type }) => type === "presence.visible")).toEqual([
      { type: "presence.visible", visible: false },
      { type: "presence.visible", visible: true },
    ]);
  });

  it("says a page is hidden as soon as a new socket's session opens", () => {
    const { host, transport } = setup();
    host.platform.visibility.current = () => "hidden";
    transport.connected();
    transport.receive(snapshot([...ALL, "presence.visible"]));
    expect(transport.sent).toContainEqual({ type: "presence.visible", visible: false });
  });
});

describe("drafts and instant send (MIPI-129)", () => {
  const CONTROL = [...ALL, "run.control"];
  const open = () => {
    const made = setup();
    made.transport.connected();
    made.transport.receive(snapshot(CONTROL));
    made.transport.clear();
    return made;
  };
  type Made = ReturnType<typeof open>;
  const shown = ({ client }: Made) => client.getState().sending.map(({ text }) => text);
  const draft = ({ client }: Made, id = 1) => client.getState().drafts.get(id);
  const submits = ({ transport }: Made) =>
    transport.sent.filter((frame) => (frame as { type: string }).type === "prompt.submit") as {
      requestId: string;
      content: string;
    }[];
  /** Lets the client act on an answer. */
  const turn = async () => {
    for (let count = 0; count < 5; count++) await Promise.resolve();
  };
  const answer = async (made: Made, ok = true) => {
    const { requestId } = submits(made).at(-1)!;
    made.transport.receive({
      type: "command.result",
      command: "prompt.submit",
      requestId,
      ...(ok
        ? { ok, conversationId: 1, submissionId: 4 }
        : { ok, error: { code: "command_failed", message: "MiPi is paused." } }),
    });
    await turn();
  };

  const live = (active: boolean) => ({
    type: "conversation.view",
    conversationId: 1,
    view: { conversation: { id: 1 }, entries: [], docs: { "pi.live": active ? { run: {} } : {} } },
  });

  describe("the strip's Stop (MIPI-157 PR 4)", () => {
    const row = (kind: string) => ({
      conversationId: 6,
      parentId: 1,
      task: "Fix the test",
      more: 0,
      activity: { kind },
    });
    const working = (kind = "thinking") => {
      const made = open();
      made.transport.receive(snapshot([...CONTROL, "workers"]));
      made.transport.receive({ type: "workers.list", workers: [row(kind)] });
      made.transport.clear();
      return made;
    };
    const sent = (made: Made) => made.transport.sent.find(({ type }) => type === "worker.stop")!;
    const reply = (made: Made, withdrawn: string[]) =>
      made.transport.receive({
        type: "command.result",
        command: "worker.stop",
        requestId: sent(made).requestId,
        ok: true,
        conversationId: 6,
        withdrawn,
      });

    it("puts the unread messages back in that bot's draft, and marks it as stopping meanwhile", async () => {
      const made = working();
      made.client.setDraft(6, "typed since");
      const stopped = made.client.stopWorker(1, 6);
      expect(sent(made)).toMatchObject({ conversationId: 6, parentId: 1 });
      expect(made.client.getState().stopping.has(6)).toBe(true);
      expect(await made.client.stopWorker(1, 6)).toBe(false);
      reply(made, ["Make it short"]);
      expect(await stopped).toBe(true);
      expect(made.client.getState().stopping.size).toBe(0);
      expect(draft(made, 6)).toBe("Make it short\n\ntyped since");
      expect(draft(made)).toBeUndefined();
    });

    it("marks nothing as stopping when the work only waits: the bot's own run goes on", async () => {
      const made = working("queued");
      const stopped = made.client.stopWorker(1, 6);
      expect(made.client.getState().stopping.size).toBe(0);
      reply(made, []);
      expect(await stopped).toBe(true);
    });

    it("takes waiting work out while the bot itself is being stopped here, once however often it is pressed (#228 review)", async () => {
      const made = working("queued");
      const own = made.client.stopRun(6);
      expect(made.client.getState().stopping.has(6)).toBe(true);
      const stopped = made.client.stopWorker(1, 6);
      expect(await made.client.stopWorker(1, 6)).toBe(false);
      const presses = () => made.transport.sent.filter(({ type }) => type === "worker.stop");
      expect(presses()).toHaveLength(1);
      reply(made, []);
      expect(await stopped).toBe(true);
      // The bot's own Stop is still on its way: this one didn't end it.
      expect(made.client.getState().stopping.has(6)).toBe(true);
      const stop = made.transport.sent.find(({ type }) => type === "conversation.stop")!;
      made.transport.receive({
        type: "command.result",
        command: "conversation.stop",
        requestId: stop.requestId,
        ok: true,
        conversationId: 6,
        withdrawn: [],
      });
      expect(await own).toBe(true);
      // Answered: more work that waits there later can be stopped too.
      void made.client.stopWorker(1, 6);
      expect(presses()).toHaveLength(2);
    });

    it("sends it again after a reconnect, and gives it up on an agent that doesn't know it", async () => {
      const made = working();
      const stopped = made.client.stopWorker(1, 6);
      const { requestId } = sent(made);
      made.transport.drop();
      made.transport.clear();
      made.transport.receive(snapshot([...CONTROL, "workers"]));
      expect(sent(made)).toMatchObject({ requestId });
      made.transport.drop();
      made.transport.clear();
      made.transport.receive(snapshot(CONTROL));
      expect(await stopped).toBe(false);
      expect(sent(made)).toBeUndefined();
      expect(made.client.getState().workers).toEqual([]);
      expect(await made.client.stopWorker(1, 6)).toBe(false);
      expect(sent(made)).toBeUndefined();
    });

    it("shows no work while disconnected, as with approvals (#228 review)", () => {
      const made = working("stopping");
      expect(made.client.getState().workers).toHaveLength(1);
      made.transport.drop();
      expect(made.client.getState().workers).toEqual([]);
    });

    it("keeps the plans that come with the work, and lets them go with it (MIPI-174)", () => {
      const made = working();
      made.transport.receive(snapshot([...CONTROL, "workers", "plans"]));
      expect(made.client.getState().plans.size).toBe(0);
      const plan = {
        entries: [{ id: "s1", content: "Read", status: "in_progress" }],
        updatedAt: 5,
      };
      made.transport.receive({
        type: "workers.list",
        workers: [{ ...row("thinking"), plan }],
        plans: [{ conversationId: 1, ...plan }],
      });
      expect(made.client.getState().workers[0]?.plan).toEqual(plan);
      expect(made.client.getState().plans.get(1)).toEqual(plan);
      made.transport.receive({ type: "workers.list", workers: [row("thinking")] });
      expect(made.client.getState().plans.size).toBe(0);
      expect(made.client.getState().workers).toHaveLength(1);
      // An agent that no longer says it has plans: what was kept goes at once, and what still comes is left out.
      const full = {
        type: "workers.list",
        workers: [{ ...row("thinking"), plan }],
        plans: [{ conversationId: 1, ...plan }],
      };
      const none = () => {
        const { plans, workers } = made.client.getState();
        expect(plans.size).toBe(0);
        expect(workers).toEqual([row("thinking")]);
      };
      made.transport.receive(full);
      expect(made.client.getState().plans.size).toBe(1);
      made.transport.receive(snapshot([...CONTROL, "workers"]));
      none();
      made.transport.receive(full);
      none();
    });

    it("reads an activity a newer agent added as plain work", () => {
      expect(working("dreaming").client.getState().workers[0]?.activity).toEqual({
        kind: "thinking",
      });
    });
  });

  it.each([false, true])(
    "sends a busy draft as a steer (image: %s) only with run control",
    async (image) => {
      for (const control of [true, false]) {
        const made = open();
        made.transport.receive(snapshot([...(control ? CONTROL : ALL), "chat.images"]));
        made.transport.receive(live(true));
        expect(made.client.getState().session.snapshots[1]?.live?.active).toBe(true);
        made.client.setDraft(1, "correction");
        if (image) made.client.setPictures(1, [{ mimeType: "image/png", data: "YQ==" }]);
        expect(made.client.sendDraft(1)).toBe(true);
        const command = submits(made).at(-1)!;
        if (control) expect(command).toMatchObject({ mode: "steer" });
        else expect(command).not.toHaveProperty("mode");
        if (image) expect(command).toHaveProperty("images");
        await answer(made);
      }
    },
  );

  it("queues explicitly and sends normally while idle", async () => {
    const made = open();
    made.transport.receive(live(true));
    made.client.setDraft(1, "later");
    expect(made.client.sendDraft(1, { mode: "followUp" })).toBe(true);
    expect(submits(made).at(-1)).toMatchObject({ mode: "followUp" });
    await answer(made);
    made.transport.receive(live(false));
    made.client.setDraft(1, "idle");
    expect(made.client.sendDraft(1)).toBe(true);
    expect(submits(made).at(-1)).not.toHaveProperty("mode");
  });

  it("strips a pending steer mode when reconnecting to an older agent", async () => {
    const made = open();
    made.transport.receive(live(true));
    made.client.setDraft(1, "correction");
    made.client.sendDraft(1);
    const initial = submits(made).at(-1)!;
    expect(initial).toMatchObject({ mode: "steer" });
    made.transport.drop();
    made.transport.clear();
    made.transport.receive(snapshot(ALL));
    expect(submits(made).at(-1)).toMatchObject({ requestId: initial.requestId });
    expect(submits(made).at(-1)).not.toHaveProperty("mode");
    await answer(made);
  });

  it.each([false, true])(
    "keeps Stop and sends blocked until cleanup even if the idle view comes first (%s)",
    async (viewFirst) => {
      const made = open();
      made.transport.receive(snapshot([...CONTROL, "chat.images"]));
      made.transport.receive(live(true));
      const stopped = made.client.stopRun(1);
      expect(made.client.getState().stopping.has(1)).toBe(true);
      const stop = made.transport.sent.find(({ type }) => type === "conversation.stop")!;
      if (viewFirst) made.transport.receive(live(false));
      expect(made.client.getState().stopping.has(1)).toBe(true);
      const picture = { mimeType: "image/png", data: "YQ==" };
      made.client.setDraft(1, "next");
      made.client.setPictures(1, [picture]);
      expect(made.client.sendDraft(1)).toBe(false);
      expect(made.client.sendDraft(1, { mode: "followUp" })).toBe(false);
      await made.client.sendNow(1, 7);
      expect(made.transport.sent.filter(({ type }) => type === "queued.steer")).toEqual([]);
      expect(submits(made)).toEqual([]);
      // A retained input may start before the original Stop receipt.
      made.transport.receive(live(true));
      expect(await made.client.stopRun(1)).toBe(false);
      expect(made.transport.sent.filter(({ type }) => type === "conversation.stop")).toHaveLength(
        1,
      );
      made.transport.receive({
        type: "command.result",
        command: "conversation.stop",
        requestId: stop.requestId,
        ok: true,
        conversationId: 1,
        withdrawn: [],
      });
      await stopped;
      expect(made.client.getState().stopping.has(1)).toBe(false);
      const steered = made.client.sendNow(1, 7);
      const steer = made.transport.sent.find(({ type }) => type === "queued.steer")!;
      expect(steer).toMatchObject({ conversationId: 1, submissionId: 7 });
      made.transport.receive({
        type: "command.result",
        command: "queued.steer",
        requestId: steer.requestId,
        ok: true,
        conversationId: 1,
        submissionId: 7,
      });
      await steered;
      expect(draft(made)).toBe("next");
      expect(made.client.getState().pictures.get(1)).toEqual([picture]);
      made.transport.receive(live(false));
      expect(made.client.sendDraft(1)).toBe(true);
      expect(submits(made).at(-1)).toMatchObject({ content: "next", images: [picture] });
      await answer(made);
    },
  );

  it("shows a message at once, empties the draft, and keeps other bots' drafts", async () => {
    const made = open();
    made.client.setDraft(1, " hello ");
    made.client.setDraft(2, "for later");
    expect(made.client.sendDraft(1)).toBe(true);
    expect(shown(made)).toEqual(["hello"]);
    expect([draft(made), draft(made, 2)]).toEqual([undefined, "for later"]);
    expect(made.client.sendDraft(1)).toBe(false);
    // Accepted, and its copy never shows here: it goes by itself.
    await answer(made);
    expect(shown(made)).toEqual(["hello"]);
    made.host.runTimers();
    expect(shown(made)).toEqual([]);
  });

  it("replays an image-only send with the same identity and restores refused files beside newer edits", async () => {
    const made = open();
    const capabilities = [...CONTROL, "chat.images"];
    made.transport.receive(snapshot(capabilities));
    const first = { mimeType: "image/png", data: "YQ==" };
    const second = { mimeType: "image/png", data: "Yg==" };
    made.client.setPictures(1, [first]);
    expect(made.client.sendDraft(1)).toBe(true);
    const request = submits(made)[0]!;
    expect(request).toMatchObject({
      content: "",
      images: [first],
      requestId: made.client.getState().sending[0]!.id,
    });
    made.client.setPictures(1, [second]);
    made.client.setDraft(1, "new caption");
    made.transport.drop();
    made.transport.clear();
    made.transport.receive(snapshot(capabilities));
    expect(submits(made)).toEqual([request]);
    await answer(made, false);
    expect(made.client.getState().pictures.get(1)).toEqual([first, second]);
    expect(draft(made)).toBe("new caption");
    expect(shown(made)).toEqual([]);
  });

  const photo = { mimeType: "image/png", data: "YQ==" };
  const displayed = (ids: number[], queue: number[] = []) => ({
    type: "conversation.view",
    conversationId: 1,
    view: {
      conversation: { id: 1 },
      entries: ids.map((id) => ({
        id,
        conversationId: 1,
        kind: "pi.user",
        model: [
          {
            role: "user",
            timestamp: 1,
            content: [
              { type: "text", text: "same" },
              { type: "image", mimeType: "image/png", data: "" },
            ],
          },
        ],
      })),
      docs: {
        "pi.inbox": {
          items: queue.map((id) => ({
            id,
            mode: "followUp",
            content: [
              { type: "text", text: "same" },
              { type: "image", mimeType: "image/png", data: "" },
            ],
          })),
        },
      },
    },
  });
  it("automatically backfills the small watch window even without upload capability", async () => {
    const made = open();
    made.transport.receive(snapshot([...CONTROL, "chat.boundedHistory"]));
    const frame = displayed([41, 42]);
    made.transport.receive({ ...frame, view: { ...frame.view, before: 40 } });
    await turn();
    expect(made.transport.sent).toContainEqual(
      expect.objectContaining({
        type: "conversation.entries",
        conversationId: 1,
        order: "descending",
      }),
    );
    expect(made.client.getState().session.snapshots[1]?.entries[0]?.text).toContain("[Image]");
  });
  it("resumes the main watch before paging a gap the next view can fill", async () => {
    const { client, transport } = open();
    const capabilities = [...CONTROL, "chat.boundedHistory"];
    transport.receive(snapshot(capabilities));
    transport.receive(displayed([1, 2, 3, 4]));
    transport.drop();
    transport.clear();
    transport.receive(snapshot(capabilities));
    const resume = transport.sent.find((frame) => frame.type === "conversation.open")!;
    expect(resume).toMatchObject({ conversationId: 1, from: 5 });
    const first = displayed([6, 7]);
    transport.receive({ ...first, view: { ...first.view, before: 5 } });
    const resumed = displayed([5, 6, 7]);
    transport.receive({ ...resumed, view: { ...resumed.view, before: 4 } });
    transport.receive({
      type: "command.result",
      command: "conversation.open",
      requestId: resume.requestId,
      ok: true,
    });
    await turn();
    expect(transport.types()).not.toContain("conversation.entries");
    expect(client.getState().session.snapshots[1]?.gaps).toEqual([]);
    expect(client.getState().session.snapshots[1]?.entries.map(({ id }) => id)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
  });
  it("backfills folded live gaps on both tabs and retries a failed gap only after reconnect", async () => {
    const capabilities = [...CONTROL, "chat.boundedHistory"];
    const tabs = [open(), open()];
    for (const tab of tabs) {
      tab.transport.receive(snapshot(capabilities));
      tab.transport.receive(displayed([1, 2, 3, 4]));
      tab.transport.receive({
        type: "conversation.ops",
        conversationId: 1,
        ops: [
          ["p", ["entries"], 4, 0, displayed([5, 6, 7, 8, 9]).view.entries],
          ["p", ["entries"], 0, 7, []],
          ["s", ["before"], 7],
        ],
      });
    }
    const pages = ({ transport }: Made) =>
      transport.sent.filter((m) => m.type === "conversation.entries");
    const deliver = (tab: Made, ids: number[]) => {
      tab.transport.receive({
        type: "command.result",
        command: "conversation.entries",
        requestId: pages(tab).at(-1)!.requestId,
        ok: true,
        conversationId: 1,
        page: { items: displayed(ids).view.entries },
      });
    };
    await turn();
    for (const tab of tabs) {
      expect(pages(tab)).toHaveLength(1);
      expect(pages(tab)[0]).toMatchObject({ minEntryId: 5, maxEntryId: 7, order: "ascending" });
    }
    const [reconnect, continuous] = tabs;
    deliver(continuous!, [5, 6, 7]);
    reconnect!.transport.receive({
      type: "command.result",
      command: "conversation.entries",
      requestId: pages(reconnect!)[0]!.requestId,
      ok: false,
      error: { code: "command_failed", message: "Unavailable" },
    });
    await turn();
    const newest = displayed([8, 9]);
    reconnect!.transport.receive({ ...newest, view: { ...newest.view, before: 7 } });
    await turn();
    expect(pages(reconnect!)).toHaveLength(1);
    expect(reconnect!.client.getState().session.snapshots[1]?.gaps).toHaveLength(1);
    reconnect!.transport.drop();
    reconnect!.transport.receive(snapshot(capabilities));
    const resume = reconnect!.transport.sent.find((frame) => frame.type === "conversation.open")!;
    reconnect!.transport.receive({ ...newest, view: { ...newest.view, before: 7 } });
    reconnect!.transport.receive({
      type: "command.result",
      command: "conversation.open",
      requestId: resume.requestId,
      ok: true,
    });
    await turn();
    expect(pages(reconnect!)).toHaveLength(2);
    deliver(reconnect!, [5, 6, 7]);
    await turn();
    for (const tab of tabs) {
      const transcript = tab.client.getState().session.snapshots[1];
      expect(transcript?.gaps).toEqual([]);
      expect(transcript?.entries.map(({ id }) => id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    }
  });
  it("keeps healing a live gap that a later view widens (MIPI-186)", async () => {
    // From Pi Durable 1.11.0 a missing run is one gap: a view further on widens the one already there.
    const { client, transport } = open();
    transport.receive(snapshot([...CONTROL, "chat.boundedHistory"]));
    transport.receive(displayed([1, 2, 3, 4]));
    const empty = displayed([]);
    transport.receive({ ...empty, view: { ...empty.view, before: 6 } });
    const later = displayed([10, 11]);
    transport.receive({ ...later, view: { ...later.view, before: 9 } });
    const pages = () => transport.sent.filter((frame) => frame.type === "conversation.entries");
    for (const ids of [
      [5, 6],
      [7, 8, 9],
    ]) {
      await turn();
      const page = pages().at(-1)!;
      expect(page).toMatchObject({ minEntryId: ids[0], order: "ascending" });
      transport.receive({
        type: "command.result",
        command: "conversation.entries",
        requestId: page.requestId,
        ok: true,
        conversationId: 1,
        page: { items: displayed(ids).view.entries },
      });
    }
    await turn();
    expect(pages()).toHaveLength(2);
    expect(client.getState().session.snapshots[1]?.gaps).toEqual([]);
    expect(client.getState().session.snapshots[1]?.entries.map(({ id }) => id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
  });
  const connectedImages = () => {
    const made = open();
    made.transport.receive(snapshot([...CONTROL, "chat.images"]));
    made.transport.receive(displayed([]));
    return made;
  };
  const sendImage = (made: Made, caption = "", data = photo.data) => {
    made.client.setPictures(1, [{ ...photo, data }]);
    made.client.setDraft(1, caption);
    expect(made.client.sendDraft(1)).toBe(true);
    return submits(made).at(-1)!.requestId;
  };
  const receipt = (
    requestId: string,
    placement: number | "pending" | "terminal",
    submissionId = 4,
  ) => ({
    type: "command.result",
    command: "prompt.submit",
    requestId,
    ok: true,
    conversationId: 1,
    submissionId,
    placement,
  });
  it.each([true, false])(
    "reconciles by entry across identical captions, ACK first %s",
    async (ackFirst) => {
      const made = connectedImages();
      const id = sendImage(made, "same");
      const ack = receipt(id, 11);
      const view = displayed([10, 11]);
      made.transport.receive(ackFirst ? ack : view);
      await turn();
      expect(shown(made)).toEqual(["same"]);
      expect(made.client.getState().session.snapshots[1]?.entries).toHaveLength(0);
      made.transport.receive(ackFirst ? view : ack);
      await turn();
      expect(shown(made)).toEqual([]);
      expect(made.client.getState().session.snapshots[1]?.entries).toHaveLength(2);
      const other = sendImage(made, "same", "Yg==");
      made.transport.receive(receipt(other, 13, 5));
      made.transport.receive(displayed([10, 11, 12]));
      expect(shown(made)).toEqual(["same"]);
      made.transport.receive(displayed([10, 11, 12, 13]));
      expect(shown(made)).toEqual([]);
    },
  );
  it("does not double render a queue update arriving before the ACK", async () => {
    const made = connectedImages();
    const id = sendImage(made);
    made.transport.receive(displayed([], [4, 5]));
    expect(made.client.getState().session.snapshots[1]?.queued).toHaveLength(0);
    made.transport.receive(receipt(id, "pending"));
    await turn();
    // It keeps its pictures here; the chat shows it and its queued copy as one row (`pendingRows`).
    expect(shown(made)).toEqual([""]);
    const state = made.client.getState();
    const rows = pendingRows(state.session.snapshots[1]!, state.sending);
    expect(rows).toMatchObject([
      { kind: "own", message: { id } },
      { kind: "queued", input: { submissionId: 5 } },
    ]);
    expect(made.client.getState().session.snapshots[1]?.queued.map((q) => q.submissionId)).toEqual([
      4, 5,
    ]);
    made.transport.receive(displayed([9], [5]));
    expect(made.transport.sent).toContainEqual(
      expect.objectContaining({ type: "prompt.placement", originalRequestId: id }),
    );
  });
  it.each([9, "terminal"] as const)(
    "resolves a replayed pending receipt to %s",
    async (placement) => {
      const made = connectedImages();
      const id = sendImage(made);
      made.transport.drop();
      made.transport.receive(snapshot([...CONTROL, "chat.images"]));
      made.transport.receive(displayed([]));
      made.transport.receive(receipt(id, "pending"));
      await turn();
      const lookup = made.transport.sent.find((m) => m.type === "prompt.placement")!;
      expect(lookup).toMatchObject({ originalRequestId: id });
      expect(shown(made)).toEqual([""]);
      made.transport.receive({
        ...receipt(String(lookup.requestId), placement),
        command: "prompt.placement",
      });
      if (placement === 9) {
        expect(shown(made)).toEqual([""]);
        made.transport.receive(displayed([9]));
      }
      expect(shown(made)).toEqual([]);
    },
  );
  it("settles an image before the held reconnect window and requests one backfill", async () => {
    const made = connectedImages();
    const id = sendImage(made);
    made.transport.drop();
    made.transport.receive(snapshot([...CONTROL, "chat.images", "chat.boundedHistory"]));
    const frame = displayed([51, 52, 53]);
    made.transport.receive({ ...frame, view: { ...frame.view, before: 50 } });
    made.transport.receive(receipt(id, 50));
    await turn();
    expect(shown(made)).toEqual([]);
    expect(made.transport.sent.filter((m) => m.type === "conversation.entries")).toHaveLength(1);
  });
  it("stops an acknowledged pending image before the queue view and forgets lookups", async () => {
    const made = connectedImages();
    const id = sendImage(made);
    made.transport.receive(receipt(id, "pending"));
    await turn();
    const lookup = made.transport.sent.find((m) => m.type === "prompt.placement")!;
    const stopped = made.client.stopRun(1);
    const stop = made.transport.sent.find((m) => m.type === "conversation.stop")!;
    made.transport.receive({
      type: "command.result",
      command: "conversation.stop",
      requestId: stop.requestId,
      ok: true,
      conversationId: 1,
      withdrawn: [""],
    });
    await stopped;
    expect(made.client.getState().session.error).toContain("Reattach");
    made.transport.receive({
      ...receipt(String(lookup.requestId), "pending"),
      command: "prompt.placement",
    });
    made.transport.receive(displayed([8]));
    expect(made.transport.sent.filter((m) => m.type === "prompt.placement")).toHaveLength(1);
  });
  it("refuses oversize restored drafts before enqueue and preserves all attachments", () => {
    const made = connectedImages();
    for (const files of [Array(5).fill(photo), [{ ...photo, data: "A".repeat(2796216) }]]) {
      made.client.setPictures(1, files);
      expect(made.client.sendDraft(1)).toBe(false);
      expect(made.client.getState().pictures.get(1)).toEqual(files);
      expect(submits(made)).toHaveLength(0);
    }
  });
  it("rechecks placement when a newer watch revision overtakes a pending lookup", async () => {
    const made = connectedImages();
    const id = sendImage(made);
    made.transport.receive(receipt(id, "pending"));
    await turn();
    const lookups = () => made.transport.sent.filter((m) => m.type === "prompt.placement");
    expect(lookups()).toHaveLength(1);
    made.transport.receive(displayed([9]));
    made.transport.receive({
      ...receipt(String(lookups()[0]!.requestId), "pending"),
      command: "prompt.placement",
    });
    expect(lookups()).toHaveLength(2);
    made.transport.receive({
      ...receipt(String(lookups()[1]!.requestId), 9),
      command: "prompt.placement",
    });
    expect(shown(made)).toEqual([]);
  });
  it("consumes each of two consecutive image-only receipts once", async () => {
    const made = connectedImages();
    const id = sendImage(made);
    sendImage(made, "", "Yg==");
    made.transport.receive(receipt(id, 5));
    await turn();
    const other = submits(made)[1]!.requestId;
    made.transport.receive(receipt(other, 6, 7));
    made.transport.receive(displayed([5]));
    expect(shown(made)).toEqual([""]);
    made.transport.receive(displayed([5, 6]));
    expect(shown(made)).toEqual([]);
  });
  it("sends two quick messages one after the other", async () => {
    const made = open();
    for (const text of ["one", "two"]) {
      made.client.setDraft(1, text);
      made.client.sendDraft(1);
    }
    expect(shown(made)).toEqual(["one", "two"]);
    expect(submits(made).map(({ content }) => content)).toEqual(["one"]);
    await answer(made);
    expect(submits(made).map(({ content }) => content)).toEqual(["one", "two"]);
  });

  it("gives a refused message back, with what followed it, above what is typed since", async () => {
    const made = open();
    for (const text of ["one", "two"]) {
      made.client.setDraft(1, text);
      made.client.sendDraft(1);
    }
    made.client.setDraft(1, "three");
    await answer(made, false);
    expect(draft(made)).toBe("one\n\ntwo\n\nthree");
    expect(shown(made)).toEqual([]);
    expect(submits(made)).toHaveLength(1);
    expect(made.client.getState().session.error).toBe("MiPi is paused.");
  });

  it("keeps the draft while offline", () => {
    const made = setup();
    made.client.setDraft(1, "hello");
    expect(made.client.sendDraft(1)).toBe(false);
    expect(draft(made)).toBe("hello");
  });

  it("puts what a Stop withdrew in that conversation's draft, beside what is typed", async () => {
    const made = open();
    made.client.setDraft(1, "typed");
    const stopped = made.client.stopRun(1);
    made.client.openConversation(2);
    const stop = made.transport.sent.find(
      (frame) => (frame as { type: string }).type === "conversation.stop",
    ) as { requestId: string };
    made.transport.receive({
      type: "command.result",
      command: "conversation.stop",
      requestId: stop.requestId,
      ok: true,
      conversationId: 1,
      withdrawn: ["one", "two"],
    });
    await stopped;
    expect([draft(made), draft(made, 2)]).toEqual(["one\n\ntwo\n\ntyped", undefined]);
  });

  it("says why a Stop or Send now didn't happen: offline, rolled back, or cut off", async () => {
    const error = ({ client }: Made) => client.getState().session.error;
    const offline = setup();
    await offline.client.stopRun(1);
    expect(error(offline)).toContain("You're offline");

    const rolledBack = open();
    const steered = rolledBack.client.sendNow(1, 7);
    rolledBack.transport.drop();
    rolledBack.transport.receive(snapshot(ALL));
    await steered;
    expect(error(rolledBack)).toContain("This version of MiPi can't");

    const cut = open();
    cut.transport.receive(live(true));
    const stopped = cut.client.stopRun(1);
    expect(cut.client.getState().stopping.has(1)).toBe(true);
    cut.client.stop();
    await stopped;
    expect(cut.client.getState().stopping.has(1)).toBe(false);
    expect(error(cut)).toContain("may not have happened");
  });
});

describe("message search and jumping to a message (MIPI-132)", () => {
  const SEARCH = [...ALL, "history.search"];
  const answer = (requestId: string, query: string, matches: object[] = []) => ({
    type: "command.result",
    command: "history.search",
    requestId,
    ok: true,
    search: { query, includeArchived: false, matches, moreMatches: false, scanLimitHit: false },
  });
  const entry = (id: number, conversationId = 1) => ({
    id,
    conversationId,
    kind: "pi.user",
    model: [{ role: "user", content: `message ${id}`, timestamp: id }],
  });
  const view = (conversationId: number, ids: readonly number[], before?: number) => ({
    type: "conversation.view",
    conversationId,
    view: {
      conversation: { id: conversationId },
      entries: ids.map((id) => entry(id, conversationId)),
      docs: {},
      ...(before === undefined ? {} : { before }),
    },
  });

  it("searches only an agent that offers it, and only the newest search's answer counts", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(ALL));
    await expect(client.searchHistory("bike", false)).resolves.toMatchObject({ kind: "failed" });
    expect(transport.types()).not.toContain("history.search");

    transport.receive(snapshot(SEARCH));
    const older = client.searchHistory("bik", false);
    const newer = client.searchHistory("  bike ", true);
    const [first, second] = transport.sent.filter(({ type }) => type === "history.search");
    expect(second).toMatchObject({ query: "bike", includeArchived: true });
    transport.receive(
      answer(second!["requestId"] as string, "bike", [
        {
          conversationId: 1,
          entryId: 5,
          role: "user",
          snippet: "bike",
          matchStart: 0,
          matchLength: 4,
        },
      ]),
    );
    transport.receive(answer(first!["requestId"] as string, "bik"));
    await expect(newer).resolves.toMatchObject({ kind: "done", answer: { query: "bike" } });
    await expect(older).resolves.toEqual({ kind: "superseded" });
  });

  it.each([
    ["a blank name", { name: " " }],
    ["an id of 0", { name: "Scout", conversationId: 0 }],
    ["a negative id", { name: "Scout", conversationId: -1 }],
  ])("refuses a found message whose sender has %s (MIPI-253)", (_, sender) => {
    const hit = { conversationId: 1, entryId: 5, role: "user", snippet: "bike" };
    const frame = (from: object) =>
      JSON.stringify(
        answer("s", "bike", [{ ...hit, matchStart: 0, matchLength: 4, sender: from }]),
      );
    expect(() =>
      parseServerEventEnvelope(frame({ name: "Scout", conversationId: 7 })),
    ).not.toThrow();
    expect(() => parseServerEventEnvelope(frame(sender))).toThrow("Search sender");
  });

  it("settles a search on a close", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(SEARCH));
    const waiting = client.searchHistory("bike", false);
    transport.drop();
    await expect(waiting).resolves.toMatchObject({ kind: "failed" });
  });

  it("jumps at once to a message the transcript holds", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(SEARCH));
    transport.receive(view(1, [40, 41]));
    transport.clear();
    await client.openEntry(1, 40);
    expect(client.getState().jump).toEqual({ conversationId: 1, entryId: 40, status: "ready" });
    expect(transport.types()).not.toContain("conversation.entries");
    client.clearJump();
    expect(client.getState().jump).toBeUndefined();
  });

  it.each([false, true])(
    "opens a distant search hit without downloading the middle (bounded history %s)",
    async (bounded) => {
      const { client, transport } = setup();
      transport.connected();
      transport.receive(
        snapshot(bounded ? [...SEARCH, "chat.boundedHistory"] : SEARCH, [
          { id: 1, kind: "main" },
          { id: 2, kind: "bot", name: "Garden" },
        ]),
      );
      transport.clear();
      const jumping = client.openEntry(2, 30);
      expect(client.getState().jump).toMatchObject({ status: "loading" });
      expect(transport.sent[0]).toMatchObject({ type: "conversation.open", conversationId: 2 });
      transport.receive(view(2, [200, 201, 202, 203], 199));
      await vi.waitFor(() =>
        expect(transport.sent.filter(({ type }) => type === "conversation.entries")).toHaveLength(
          2,
        ),
      );
      const [upTo, after] = transport.sent.filter(({ type }) => type === "conversation.entries");
      expect(upTo).toMatchObject({
        conversationId: 2,
        maxEntryId: 30,
        order: "descending",
        limit: 26,
      });
      expect(after).toMatchObject({
        conversationId: 2,
        minEntryId: 31,
        order: "ascending",
        limit: 25,
      });
      // 26 up to the message (one more before the window), and 25 after it.
      const below = Array.from({ length: 26 }, (_, index) => entry(30 - index, 2));
      const above = Array.from({ length: 25 }, (_, index) => entry(31 + index, 2));
      transport.receive({
        type: "command.result",
        command: "conversation.entries",
        requestId: upTo!["requestId"],
        ok: true,
        conversationId: 2,
        page: { items: below, next: {} },
      });
      transport.receive({
        type: "command.result",
        command: "conversation.entries",
        requestId: after!["requestId"],
        ok: true,
        conversationId: 2,
        page: { items: above, next: {} },
      });
      await jumping;
      expect(client.getState().jump).toEqual({ conversationId: 2, entryId: 30, status: "ready" });
      const snapshotOf = client.getState().session.snapshots[2]!;
      const ids = snapshotOf.entries.map(({ id }) => id);
      expect(ids[0]).toBe(6);
      expect(ids).toContain(30);
      expect(ids.at(-1)).toBe(203);
      // Missing between the window and the newest entries, and more before the window.
      const jumpGap = expect.objectContaining({ after: 55, upTo: 200 });
      expect(snapshotOf.gaps).toEqual([jumpGap]);
      expect(snapshotOf.earlier).toBe(true);
      await Promise.resolve();
      expect(transport.sent.filter(({ type }) => type === "conversation.entries")).toHaveLength(2);

      if (bounded) {
        transport.clear();
        transport.receive(view(2, [206, 207], 205));
        await vi.waitFor(() =>
          expect(transport.sent).toEqual([
            expect.objectContaining({
              type: "conversation.entries",
              minEntryId: 204,
              maxEntryId: 205,
            }),
          ]),
        );
        transport.receive({
          type: "command.result",
          command: "conversation.entries",
          requestId: transport.sent[0]!.requestId,
          ok: true,
          conversationId: 2,
          page: { items: [entry(204, 2), entry(205, 2)] },
        });
        await vi.waitFor(() =>
          expect(client.getState().session.snapshots[2]?.gaps).toEqual([jumpGap]),
        );
        expect(transport.sent).toHaveLength(1);
      }
    },
  );

  it("says so when the message is gone, and a switch by hand ends a jump", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(SEARCH));
    transport.receive(view(1, [200], 199));
    transport.clear();
    const jumping = client.openEntry(1, 30);
    await vi.waitFor(() =>
      expect(transport.sent.filter(({ type }) => type === "conversation.entries")).toHaveLength(2),
    );
    const [upTo, after] = transport.sent.filter(({ type }) => type === "conversation.entries");
    transport.receive({
      type: "command.result",
      command: "conversation.entries",
      requestId: upTo!["requestId"],
      ok: true,
      page: { items: [entry(29)] },
    });
    transport.receive({
      type: "command.result",
      command: "conversation.entries",
      requestId: after!["requestId"],
      ok: true,
      page: { items: [] },
    });
    await jumping;
    expect(client.getState().jump).toEqual({ conversationId: 1, entryId: 30, status: "missing" });
    client.openConversation(1);
    expect(client.getState().jump).toBeUndefined();
  });

  it("refuses text the agent would close the connection over, without sending it (review of #149)", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(snapshot(SEARCH));
    transport.clear();
    await expect(client.searchHistory("a\u0000b", false)).resolves.toMatchObject({
      kind: "failed",
    });
    await expect(client.searchHistory("half \uD800", false)).resolves.toMatchObject({
      kind: "failed",
    });
    expect(transport.sent).toEqual([]);
  });

  it("fails a jump whose conversation won't open, instead of waiting (review of #149)", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(
      snapshot(SEARCH, [
        { id: 1, kind: "main" },
        { id: 2, kind: "bot" },
      ]),
    );
    transport.clear();
    const jumping = client.openEntry(2, 30);
    const open = transport.sent.find(({ type }) => type === "conversation.open")!;
    transport.receive({
      type: "command.result",
      command: "conversation.open",
      requestId: open["requestId"],
      ok: false,
      error: { code: "not_found", message: "No such conversation" },
    });
    await jumping;
    expect(client.getState().jump).toBeUndefined();
    expect(client.getState().session.error).toBe("No such conversation");
  });

  it("waits for a fresh view of a chat seen earlier, and jumps into an archived one too (review of #149)", async () => {
    const { client, transport } = setup();
    transport.connected();
    transport.receive(
      snapshot(SEARCH, [
        { id: 1, kind: "main" },
        { id: 2, kind: "bot", name: "Garden", archivedAt: 5 },
      ]),
    );
    // Seen before, then left: its held view is stale.
    client.openConversation(2);
    transport.receive(view(2, [10]));
    client.openConversation(1);
    transport.clear();
    const jumping = client.openEntry(2, 12);
    await Promise.resolve();
    // Nothing loaded from the stale view: the jump waits for the view the switch asked for.
    expect(transport.types()).toEqual(["conversation.open"]);
    transport.receive(view(2, [10, 11, 12]));
    await jumping;
    expect(client.getState().jump).toEqual({ conversationId: 2, entryId: 12, status: "ready" });
    expect(transport.types()).toEqual(["conversation.open"]);
  });
});
