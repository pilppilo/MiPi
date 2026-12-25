import { MAX_FILES, MAX_UPLOAD, decodedLength, type Attachment } from "../../lib/chat-images.ts";
/**
 * The web session's core (COD-245): the chat connection, protocol framing, the outbox and its replay, transcript
 * paging, on-demand usage reads and the diagnostics live tail. Plain TypeScript with no DOM and no React: the host
 * gives it a `Transport` and a `Platform`, and a view subscribes to its state (`usePiSession.ts` for React). It
 * compiles under `tsconfig.session.json` and is tested in Vitest with fakes.
 */
import {
  applyImmutable,
  BACKGROUND_CONTEXT,
  BOT_MARKS_CAPABILITY,
  ConversationTranscript,
  DEFAULT_DIAG_TAIL,
  MAX_ENTRY_PAGE,
  MAX_PROMPT_CHARACTERS,
  mainConversationId,
  parseServerEventEnvelope,
  type AgentHeldAction,
  type ApprovalDecision,
  type ApprovalSummary,
  type BotLook,
  type ClientCommand,
  type CommandResult,
  type CompactionPolicy,
  type ConversationSummary,
  type ConversationView,
  type Cursor,
  type EntryRecord,
  type HistorySearchAnswer,
  MAX_HISTORY_QUERY_CHARACTERS,
  type ModelDefaultsPatch,
  type ModelRef,
  type ModelSetting,
  type ModelThinkingLevel,
  type Options,
  type Page,
  type PromptMode,
  type ProviderSetting,
  type DailyCapsChange,
  type UsageReadout,
  type BotPersonality,
  type WorkerSummary,
} from "../../protocol.ts";
import { CommandOutbox, type RetriableCommand } from "./command-outbox.ts";
import {
  type DiagAction,
  type DiagState,
  diagReducer,
  initialDiagState,
  lastDiagId,
} from "./diag-buffer.ts";
import { type Drafts, NO_DRAFTS, withDraft, withReturned } from "./drafts.ts";
import type { Platform } from "./platform.ts";
import { type SendingMessage, sendingMessage, stillSending } from "./sending.ts";
import {
  conversationAfterSnapshot,
  initialSessionState,
  sessionReducer,
  type SessionAction,
  type SessionState,
  type TranscriptGap,
} from "./session-state.ts";
import type { ConnectTransport, Transport, TransportEvent } from "./transport.ts";

export type DecisionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/** How a settings change ended: the agent's own reason when it refused, shown beside the form that sent it. */
export type MutationResult =
  | { readonly ok: true; readonly providerSetting?: ProviderSetting }
  | Extract<DecisionResult, { readonly ok: false }>;

/** A creation form reports whether it accepted this request's refusal for inline display. */
export type CreationRefusal = (message: string) => boolean;

/** How a Stop ended (MIPI-71): the queued web messages it withdrew, oldest first, to put back in a draft. */
export type StopResult =
  | {
      readonly ok: true;
      readonly withdrawn: readonly string[];
      /** The messages on their way there stay: the bot goes on reading them. */
      readonly kept?: boolean;
    }
  | Extract<DecisionResult, { readonly ok: false }>;

/** Sent only to an agent with `run.control`: an older one would refuse the frame and close the socket. */
const RUN_CONTROL_COMMANDS: ReadonlySet<RetriableCommand["type"]> = new Set([
  "conversation.stop",
  "queued.steer",
]);
/** The same for `workers` (MIPI-157 PR 4). */
const WORKER_COMMANDS: ReadonlySet<RetriableCommand["type"]> = new Set(["worker.stop"]);
const RUN_CONTROL_UNAVAILABLE = "This version of MiPi can't stop a reply or send into one.";
const RUN_CONTROL_OFFLINE =
  "You're offline, so MiPi didn't get that. Try again once it's connected.";
const RUN_CONTROL_CLOSED =
  "The connection closed before MiPi answered, so that may not have happened.";

/** An accepted message whose copy never shows (its chat isn't open, or a Stop withdrew it) goes after this long. */
const SENDING_SETTLE_MS = 2_000;

/** A conversation's own settings (`conversation.configure`). Null goes back to the agent's default. */
export type ConversationChange = {
  readonly model?: string | ModelRef | null;
  readonly thinkingLevel?: ModelThinkingLevel | null;
  readonly compaction?: Partial<CompactionPolicy> | null;
  readonly profile?: string | null;
  /** MIPI-147: MiPi's or a purpose bot's; null goes back to the default. Needs `bot.personality`. */
  readonly personality?: BotPersonality | null;
  /** MIPI-153: MiPi's or a purpose bot's opt-in tool groups, on or off by id. Needs `bot.toolGroups`. */
  readonly toolGroups?: Readonly<Record<string, boolean>>;
};

/** The settings commands whose results come back to their caller (COD-273), not to the session's error line. */
type SettingsCommand = Extract<
  ClientCommand,
  {
    readonly type:
      | "settings.update"
      | "usage.caps.update"
      | "provider.save"
      | "provider.delete"
      | "model.save"
      | "model.delete";
  }
>;
const SETTINGS_COMMANDS = new Set<string>([
  "usage.caps.update",
  "settings.update",
  "provider.save",
  "provider.delete",
  "model.save",
  "model.delete",
]);
/** The capability each settings command needs, and what to say without it. */
const MODELS_CONFIGURE = {
  capability: "models.configure",
  missing: "This agent can't change models and providers.",
} as const;
const USAGE_CONFIGURE = {
  capability: "usage.configure",
  missing: "This agent can't change its daily caps here.",
} as const;
const SETTINGS_CONNECTION_CLOSED = "The connection closed before the agent answered.";

const NO_APPROVALS: readonly ApprovalSummary[] = [];
const APPROVAL_CONNECTION_CLOSED = "The connection closed before the agent answered.";
const NO_HELD: readonly AgentHeldAction[] = [];
const HELD_UNAVAILABLE = "This agent has no list of waiting actions.";
const APPROVALS_UNAVAILABLE = "This agent does not support approvals.";

type EntryPage = Page<EntryRecord, Cursor>;

/** How a message search (MIPI-132) ended. `superseded`: a newer search was asked for, and this answer is dropped. */
export type HistorySearchOutcome =
  | { readonly kind: "done"; readonly answer: HistorySearchAnswer }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "superseded" };

/**
 * A message a search hit, being opened (MIPI-132): `loading` while its entries come, `ready` for the transcript to
 * scroll to, `missing` when the conversation no longer has it. Cleared once the transcript scrolled, or on a switch.
 */
export type JumpTarget = {
  readonly conversationId: number;
  readonly entryId: number;
  readonly status: "loading" | "ready" | "missing";
};

const SEARCH_UNAVAILABLE = "This version of MiPi can't search messages.";
const SEARCH_CLOSED = "The connection closed before MiPi answered. Try again.";
const SEARCH_OFFLINE = "You're offline. Try again once MiPi is connected.";
/** Entries loaded on each side of a jump's target when it isn't in the transcript already. */
const JUMP_RADIUS = 25;

/** A `conversation.entries` command waiting for its result. */
type PendingPage = {
  readonly resolve: (page: EntryPage) => void;
  readonly reject: (error: Error) => void;
};

const terminalProtocolClose = (code: number): boolean => code === 1002 || code === 1009;

const NO_WORKERS: readonly WorkerSummary[] = [];

const CONNECTION_FAILED = "The session connection failed.";

/** Everything a view draws of the session. A new object on every change, the same one otherwise. */
export interface SessionClientState {
  readonly session: SessionState;
  /** The models and profiles the pickers offer; undefined until the agent sent them. */
  readonly options: Options | undefined;
  /** The last usage readout (M9), read only when a view asks (`refreshUsage`); a failed read keeps it. */
  readonly usage: UsageReadout | undefined;
  readonly usageLoading: boolean;
  /** Why the last usage read failed, if it did. Never on the session's error line. */
  readonly usageError: string | undefined;
  /** The diagnostic events and health Settings → Diagnostics shows (COD-236), apart from the transcript's state. */
  readonly diag: DiagState;
  readonly approvals: readonly ApprovalSummary[];
  /** What waits for the owner's yes, or runs after it (MIPI-201), in every chat. */
  readonly held: readonly AgentHeldAction[];
  /** The work bots are doing for one another (MIPI-157 PR 4), of every parent. */
  readonly workers: readonly WorkerSummary[];
  /** One unsent text per conversation (`drafts.ts`). */
  readonly drafts: Drafts;
  readonly pictures: ReadonlyMap<number, readonly Attachment[]>;
  /** Messages on their way, oldest first (`sending.ts`). */
  readonly sending: readonly SendingMessage[];
  readonly stopping: ReadonlySet<number>;
  /** The message a search hit is opening (MIPI-132), until the transcript scrolled to it. */
  readonly jump: JumpTarget | undefined;
}

export interface SessionClientOptions {
  readonly sessionId: string;
  /** The conversation to open first (the page's `?conversation=`); MiPi otherwise. */
  readonly initialConversationId?: number;
  readonly connect: ConnectTransport;
  readonly platform: Platform;
}

/** One connection's own state: what a reconnect of the same transport keeps, and a new `start()` resets. */
interface Connection {
  readonly transport: Transport;
  /** The agent refused the protocol: no reconnect, and the outbox is dropped. */
  terminal: boolean;
  /** This socket's session opened (its first snapshot arrived) since it last connected. */
  conversationOpened: boolean;
  /** The explicit watch that follows the door's initial main view on reconnect. */
  resumeOpen?: { requestId: string; conversationId: number };
  failureMessage: string;
  disposed: boolean;
  /** Stops following the page's visibility (`presence.visible`, MIPI-134). */
  unwatchVisibility?: () => void;
}

export class SessionClient {
  readonly #sessionId: string;
  readonly #connect: ConnectTransport;
  readonly #platform: Platform;
  readonly #listeners = new Set<() => void>();
  #state: SessionClientState = {
    session: initialSessionState,
    options: undefined,
    usage: undefined,
    usageLoading: false,
    usageError: undefined,
    diag: initialDiagState,
    approvals: NO_APPROVALS,
    held: NO_HELD,
    workers: NO_WORKERS,
    drafts: NO_DRAFTS,
    pictures: new Map(),
    sending: [],
    stopping: new Set(),
    jump: undefined,
  };
  // The strip's Stops still to be answered, by parent and bot: a second press sends nothing.
  readonly #workerStops = new Set<string>();
  // Whether a message is being submitted: the next one waits for its answer, so they arrive in order.
  #submitting = false;
  #connection: Connection | undefined;
  readonly #outbox = new CommandOutbox();
  #selectedConversation: number | undefined;
  // The summaries as last received, so the selection follows the agent off a conversation archived under it.
  #conversations: readonly ConversationSummary[] = [];
  // The capabilities of the agent this socket reaches, as its last snapshot said: none until one arrives.
  #capabilities: ReadonlySet<string> = initialSessionState.capabilities;
  // A conversation's view as last received, to apply operations to, and the transcript the client holds, which keeps
  // entries that left the view's window and pages in older ones.
  readonly #views = new Map<number, ConversationView>();
  readonly #transcripts = new Map<number, ConversationTranscript>();
  readonly #pages = new Map<string, PendingPage>();
  #gapRecovery = { loading: new Set<number>(), failed: new Set<string>() };
  // A live window can leave a gap above the transcript. Search jumps can deliberately leave one below it.
  readonly #liveGaps = new Map<number, readonly TranscriptGap[]>();
  readonly #decisions = new Map<string, (result: DecisionResult) => void>();
  // Merge every revision, but publish it together with the image receipt if the
  // watch wins the race. Without that receipt two tabs' photos are indistinguishable.
  readonly #backfillOnPublish = new Set<number>();
  readonly #heldViews = new Map<number, ReturnType<ConversationTranscript["merge"]>>();
  readonly #pendingImages = new Map<
    string,
    { conversationId: number; submissionId: number; lookup?: string; changed?: boolean }
  >();
  #resolveImages(conversationId: number, revision = false) {
    const snapshot = this.#state.session.snapshots[conversationId];
    if (!snapshot || !this.#capabilities.has("chat.images")) return;
    for (const [id, pending] of this.#pendingImages) {
      if (pending.conversationId !== conversationId) continue;
      if (pending.lookup) {
        if (revision) pending.changed = true;
        continue;
      }
      if (snapshot.queued.some((q) => q.submissionId === pending.submissionId)) continue;
      const requestId = this.#platform.randomId();
      pending.changed = false;
      pending.lookup = requestId;
      if (
        !this.#send({ type: "prompt.placement", conversationId, requestId, originalRequestId: id })
      )
        pending.lookup = undefined;
    }
  }
  // Settings and configure commands waiting for their results, by request id.
  readonly #mutations = new Map<string, (result: MutationResult, options?: Options) => void>();
  // Message searches waiting for their answers, by request id, and the newest: an older one's answer is dropped.
  readonly #searches = new Map<string, (outcome: HistorySearchOutcome) => void>();
  #searchRequest: string | undefined;
  // Jumps waiting for a conversation's first view, by conversation.
  readonly #viewWaiters = new Map<
    number,
    { resolve: () => void; reject: (error: Error) => void }[]
  >();
  // The newest jump asked for: an older one that finishes later changes nothing.
  #jumpToken = 0;
  // The `conversation.open` a jump sent, so a refused open fails the jump instead of leaving it waiting.
  #jumpOpen: { readonly requestId: string; readonly conversationId: number } | undefined;
  // The newest `usage.read` in flight: an older one's answer is dropped.
  #usageRequest: string | undefined;
  // A view asked for usage on an open socket whose first snapshot hasn't arrived: that snapshot decides.
  #usageWanted = false;
  // Whether Diagnostics wants the tail (asked again after a reconnect), and the newest event id held.
  #diagWanted = false;
  #diagLastId: number | undefined;
  // Whether the agent answered this socket's subscription: live events count only after that answer (`diag-buffer.ts`
  // drops them before it), so the newest id held never runs ahead of the events held.
  #diagLive = false;

  constructor(options: SessionClientOptions) {
    this.#sessionId = options.sessionId;
    this.#connect = options.connect;
    this.#platform = options.platform;
    this.#selectedConversation = options.initialConversationId;
  }

  // State for a view: `useSyncExternalStore(client.subscribe, client.getState)`.

  readonly getState = (): SessionClientState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #update(next: SessionClientState): void {
    if (next === this.#state) return;
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }

  #dispatch(action: SessionAction): void {
    const session = sessionReducer(this.#state.session, action);
    if (session !== this.#state.session) this.#update({ ...this.#state, session });
  }

  #dispatchDiag(action: DiagAction): void {
    const diag = diagReducer(this.#state.diag, action);
    if (diag !== this.#state.diag) this.#update({ ...this.#state, diag });
  }

  // The connection.

  /** Connects; the transport reconnects by itself until `stop()` or a terminal protocol error. */
  start(): void {
    if (this.#connection !== undefined && !this.#connection.disposed) return;
    let connection: Connection | undefined;
    const transport = this.#connect({
      channel: "chat",
      room: this.#sessionId,
      shouldReconnect: ({ code }) => connection?.terminal !== true && !terminalProtocolClose(code),
      onEvent: (event) => {
        if (connection !== undefined) this.#onEvent(connection, event);
      },
    });
    connection = {
      transport,
      terminal: false,
      conversationOpened: false,
      failureMessage: CONNECTION_FAILED,
      disposed: false,
    };
    // A hidden page doesn't count as the owner watching (MIPI-134): the agent hears each change.
    connection.unwatchVisibility = this.#platform.visibility.subscribe((visibility) =>
      this.#sendVisibility(visibility),
    );
    this.#connection = connection;
  }

  /** Tells the agent whether the page is on screen. Sent only on an open socket; a new one sends it on its snapshot. */
  #sendVisibility(visibility = this.#platform.visibility.current()): void {
    const transport = this.#open();
    if (transport === undefined || this.#connection?.conversationOpened !== true) return;
    // An older agent doesn't know the command, and would close the socket over it.
    if (!this.#capabilities.has("presence.visible")) return;
    this.#sendOn(transport, { type: "presence.visible", visible: visibility === "visible" });
  }

  /** Disconnects for good: commands still waiting fail. `start()` connects again. */
  stop(): void {
    const connection = this.#connection;
    if (connection === undefined || connection.disposed) return;
    connection.disposed = true;
    connection.unwatchVisibility?.();
    this.#outbox.clear();
    this.#closePages();
    this.#cancelUsage();
    this.#settleMutations(SETTINGS_CONNECTION_CLOSED);
    this.#capabilities = initialSessionState.capabilities;
    this.#resetApprovals(APPROVAL_CONNECTION_CLOSED);
    this.#setWorkers(NO_WORKERS);
    this.#diagLive = false;
    this.#dispatchDiag({ type: "stopped" });
    connection.transport.close(1000, "Session view closed");
    if (this.#connection === connection) this.#connection = undefined;
  }

  /** The open transport, or `undefined` while connecting, failed or stopped. */
  #open(): Transport | undefined {
    const connection = this.#connection;
    const transport = connection?.disposed ? undefined : connection?.transport;
    return transport !== undefined && transport.isOpen() ? transport : undefined;
  }

  #sendOn(transport: Transport, command: ClientCommand): void {
    if (command.type === "prompt.submit" && !this.#capabilities.has("run.control")) {
      transport.send(JSON.stringify({ ...command, mode: undefined }));
    } else transport.send(JSON.stringify(command));
  }

  #onEvent(connection: Connection, event: TransportEvent): void {
    // A stopped transport can report its close after another connection has started.
    if (connection.disposed) return;
    switch (event.type) {
      case "open":
        connection.conversationOpened = false;
        connection.resumeOpen = undefined;
        this.#dispatch({ type: "connection", status: "connected" });
        this.#dispatch({ type: "clear-error" });
        return;
      case "binary":
        connection.terminal = true;
        connection.failureMessage = "Server sent a binary protocol frame.";
        connection.transport.close(1002, "Binary protocol frame");
        return;
      case "message":
        this.#onMessage(connection, event.data);
        return;
      case "error":
        if (!connection.terminal) this.#dispatch({ type: "connection", status: "connecting" });
        return;
      case "close":
        this.#onClose(connection, event.code, event.reason);
        return;
      default: {
        const _: never = event;
        return;
      }
    }
  }

  #closePages(): void {
    this.#gapRecovery = { loading: new Set(), failed: new Set() };
    for (const pending of this.#pages.values()) {
      pending.reject(new Error("The session connection closed"));
    }
    this.#pages.clear();
    for (const complete of this.#searches.values())
      complete({ kind: "failed", message: SEARCH_CLOSED });
    this.#searches.clear();
    this.#searchRequest = undefined;
    for (const waiters of this.#viewWaiters.values()) {
      for (const { reject } of waiters) reject(new Error("The session connection closed"));
    }
    this.#viewWaiters.clear();
  }

  #onClose(connection: Connection, code: number, reason: string): void {
    this.#closePages();
    this.#cancelUsage();
    this.#settleMutations(SETTINGS_CONNECTION_CLOSED);
    // The new socket subscribes again (`#resubscribeDiag`); until then nothing streams.
    this.#diagLive = false;
    // The next agent may be another build (a rollback): nothing optional is sent until its snapshot says so.
    this.#capabilities = initialSessionState.capabilities;
    this.#resetApprovals(APPROVAL_CONNECTION_CLOSED);
    this.#setWorkers(NO_WORKERS);
    this.#dispatchDiag({ type: "stopped" });
    if (terminalProtocolClose(code)) {
      connection.terminal = true;
      if (connection.failureMessage === CONNECTION_FAILED && reason.length > 0) {
        connection.failureMessage = reason;
      }
    }
    if (connection.terminal) {
      if (this.#connection === connection) this.#connection = undefined;
      connection.disposed = true;
      connection.unwatchVisibility?.();
      this.#outbox.clear();
      this.#dispatch({ type: "connection", status: "failed" });
      this.#dispatch({ type: "error", message: connection.failureMessage });
    } else {
      this.#dispatch({ type: "connection", status: "connecting" });
    }
  }

  #settleMutations(message: string): void {
    for (const complete of this.#mutations.values()) complete({ ok: false, message });
    this.#mutations.clear();
  }

  #resetApprovals(message: string): void {
    for (const complete of this.#decisions.values()) complete({ ok: false, message });
    this.#decisions.clear();
    if (this.#state.approvals !== NO_APPROVALS || this.#state.held !== NO_HELD) {
      this.#update({ ...this.#state, approvals: NO_APPROVALS, held: NO_HELD });
    }
  }

  #setWorkers(workers: readonly WorkerSummary[]): void {
    const next = workers.length === 0 ? NO_WORKERS : workers;
    if (next !== this.#state.workers) this.#update({ ...this.#state, workers: next });
  }

  /** No usage read is in flight or waiting any more; the last readout and error stay. */
  #cancelUsage(): void {
    this.#usageRequest = undefined;
    this.#usageWanted = false;
    if (this.#state.usageLoading) this.#update({ ...this.#state, usageLoading: false });
  }

  /** The caps changed: a read still in flight may carry the old ones, so it is dropped for the result's readout. */
  #capsChanged(usage: UsageReadout | undefined): void {
    this.#cancelUsage();
    if (usage === undefined) this.refreshUsage();
    else this.#update({ ...this.#state, usage, usageError: undefined });
  }

  #requestUsage(transport: Transport): void {
    const requestId = this.#platform.randomId();
    this.#usageRequest = requestId;
    this.#sendOn(transport, { type: "usage.read", requestId });
  }

  /** The tail again on a new socket: from the newest event held, so nothing comes twice. */
  #resubscribeDiag(transport: Transport): void {
    if (!this.#diagWanted || !this.#capabilities.has("diagnostics")) return;
    const after = this.#diagLastId;
    this.#sendOn(transport, {
      type: "diag.subscribe",
      requestId: this.#platform.randomId(),
      ...(after === undefined ? { limit: DEFAULT_DIAG_TAIL } : { after }),
    });
  }

  #onMessage(connection: Connection, data: string): void {
    const transport = connection.transport;
    let parsed;
    try {
      parsed = parseServerEventEnvelope(data);
    } catch (error) {
      this.#platform.logError?.("Invalid session protocol frame", error);
      connection.terminal = true;
      connection.failureMessage = "Server sent an invalid protocol frame.";
      transport.close(1002, "Invalid protocol frame");
      return;
    }
    // A newer agent's frame (COD-246): ignored, so version skew never closes the socket.
    if (parsed.type === "unknown") return;

    if (parsed.type === "conversation.view") {
      if (this.#transcripts.get(parsed.conversationId)?.newest === undefined)
        this.#backfillOnPublish.add(parsed.conversationId);
      this.#showView(parsed.conversationId, parsed.view);
      return;
    }
    // Diagnostics never reach the session reducer: a live frame leaves the conversation state alone.
    if (parsed.type === "diag.event") {
      if (!this.#diagWanted || !this.#diagLive) return;
      this.#diagLastId = Math.max(this.#diagLastId ?? 0, parsed.event.id);
      this.#dispatchDiag({ type: "event", event: parsed.event });
      return;
    }
    if (parsed.type === "command.result" && parsed.command === "prompt.placement") {
      for (const [id, pending] of this.#pendingImages) {
        if (pending.lookup !== parsed.requestId) continue;
        if (!parsed.ok || parsed.placement === "pending") {
          pending.lookup = undefined;
          // A watch revision may have overtaken this lookup. Retry once per new revision.
          if (parsed.ok && pending.changed) this.#resolveImages(pending.conversationId);
        } else if (parsed.conversationId === pending.conversationId) {
          this.#pendingImages.delete(id);
          this.#imageReceipt(id, pending.conversationId, pending.submissionId, parsed.placement);
        }
        break;
      }
      return;
    }
    if (parsed.type === "command.result" && parsed.command === "diag.subscribe") {
      if (!parsed.ok) {
        this.#dispatchDiag({ type: "failed", message: parsed.error.message });
        return;
      }
      // Unsubscribed while it was on its way: the agent stops on the unsubscribe that follows it.
      if (!this.#diagWanted || parsed.diag === undefined) return;
      this.#diagLive = true;
      const newest = lastDiagId(parsed.diag.events);
      if (newest !== undefined) this.#diagLastId = Math.max(this.#diagLastId ?? 0, newest);
      this.#dispatchDiag({
        type: "snapshot",
        events: parsed.diag.events,
        health: parsed.diag.health,
      });
      return;
    }
    if (parsed.type === "command.result" && parsed.command === "diag.unsubscribe") return;
    if (parsed.type === "approvals.list") {
      if (this.#capabilities.has("approvals")) {
        const approvals = parsed.approvals.length === 0 ? NO_APPROVALS : parsed.approvals;
        if (approvals !== this.#state.approvals) this.#update({ ...this.#state, approvals });
      }
      return;
    }
    if (parsed.type === "held.list") {
      if (this.#capabilities.has("actions.held")) {
        const held = parsed.held.length === 0 ? NO_HELD : parsed.held;
        if (held !== this.#state.held) this.#update({ ...this.#state, held });
      }
      return;
    }
    if (parsed.type === "workers.list") {
      if (this.#capabilities.has("workers")) this.#setWorkers(parsed.workers);
      return;
    }
    if (parsed.type === "command.result" && this.#mutations.has(parsed.requestId)) {
      const complete = this.#mutations.get(parsed.requestId)!;
      this.#mutations.delete(parsed.requestId);
      if (parsed.command === "usage.caps.update" && parsed.ok) this.#capsChanged(parsed.usage);
      complete(
        parsed.ok ? { ok: true } : { ok: false, message: parsed.error.message },
        parsed.ok ? parsed.options : undefined,
      );
      // A settings form shows its own refusal. A bot's configure keeps the session's error line too, as before.
      if (SETTINGS_COMMANDS.has(parsed.command)) return;
    }
    if (
      parsed.type === "command.result" &&
      (parsed.command === "approval.decide" || parsed.command === "held.answer")
    ) {
      const complete = this.#decisions.get(parsed.requestId);
      this.#decisions.delete(parsed.requestId);
      complete?.(parsed.ok ? { ok: true } : { ok: false, message: parsed.error.message });
      return;
    }
    if (parsed.type === "conversation.ops") {
      const view = this.#views.get(parsed.conversationId);
      if (view !== undefined) {
        this.#showView(parsed.conversationId, applyImmutable(view, parsed.ops));
      }
      return;
    }
    if (parsed.type === "command.result" && parsed.command === "usage.read") {
      // Refreshed again since, or no longer wanted.
      if (parsed.requestId !== this.#usageRequest) return;
      this.#usageRequest = undefined;
      this.#update({
        ...this.#state,
        usageLoading: false,
        // The wire lets `usage` be absent: an answer without one is a failed read, and the last readout stays.
        ...(!parsed.ok
          ? { usageError: parsed.error.message }
          : parsed.usage === undefined
            ? { usageError: "The agent sent no usage." }
            : { usage: parsed.usage, usageError: undefined }),
      });
      return;
    }
    if (parsed.type === "options.updated") {
      this.#update({ ...this.#state, options: parsed.options });
      return;
    }
    if (parsed.type === "command.result" && parsed.command === "options.list") {
      if (parsed.ok) this.#update({ ...this.#state, options: parsed.options });
      else this.#dispatch({ type: "error", message: parsed.error.message });
      return;
    }
    if (
      parsed.type === "command.result" &&
      parsed.command === "conversation.open" &&
      parsed.requestId === connection.resumeOpen?.requestId
    ) {
      const { conversationId } = connection.resumeOpen;
      connection.resumeOpen = undefined;
      this.#healLiveGap(conversationId);
    }
    if (
      parsed.type === "command.result" &&
      parsed.command === "conversation.open" &&
      parsed.requestId === this.#jumpOpen?.requestId
    ) {
      const { conversationId } = this.#jumpOpen;
      this.#jumpOpen = undefined;
      if (!parsed.ok) this.#failViewWaiters(conversationId, new Error(parsed.error.message));
    }
    if (parsed.type === "command.result" && parsed.command === "history.search") {
      const complete = this.#searches.get(parsed.requestId);
      this.#searches.delete(parsed.requestId);
      if (complete === undefined) return;
      if (parsed.requestId !== this.#searchRequest) {
        complete({ kind: "superseded" });
        return;
      }
      this.#searchRequest = undefined;
      complete(
        !parsed.ok
          ? { kind: "failed", message: parsed.error.message }
          : parsed.search === undefined
            ? { kind: "failed", message: "MiPi sent no search results." }
            : { kind: "done", answer: parsed.search },
      );
      return;
    }
    if (parsed.type === "command.result" && parsed.command === "conversation.entries") {
      const pending = this.#pages.get(parsed.requestId);
      this.#pages.delete(parsed.requestId);
      if (parsed.ok) pending?.resolve({ items: parsed.page?.items ?? [], next: parsed.page?.next });
      else pending?.reject(new Error(parsed.error.message));
      return;
    }

    if (
      parsed.type === "error" &&
      (parsed.error.code === "invalid_message" ||
        parsed.error.code === "invalid_command" ||
        parsed.error.code === "frame_too_large")
    ) {
      connection.terminal = true;
      connection.failureMessage = parsed.error.message;
    }
    if (parsed.type === "session.snapshot") {
      // Archived under this tab: the agent moved its watch to MiPi, so the selection (and a reconnect) goes there too.
      if (connection.conversationOpened) {
        this.#selectedConversation = conversationAfterSnapshot(
          this.#conversations,
          parsed.session.conversations,
          this.#selectedConversation,
        );
      }
      this.#conversations = parsed.session.conversations;
      this.#capabilities = new Set(parsed.session.capabilities ?? []);
      for (const pending of this.#pendingImages.values()) pending.lookup = undefined;
      if (!this.#capabilities.has("approvals")) this.#resetApprovals(APPROVALS_UNAVAILABLE);
      if (!this.#capabilities.has("workers")) this.#setWorkers(NO_WORKERS);
      if (!this.#capabilities.has("usage")) {
        this.#cancelUsage();
        if (this.#state.usage !== undefined || this.#state.usageError !== undefined) {
          this.#update({ ...this.#state, usage: undefined, usageError: undefined });
        }
      }
    }
    this.#dispatch({ type: "event", event: parsed });
    if (parsed.type === "session.snapshot" && !connection.conversationOpened) {
      connection.conversationOpened = true;
      this.#sendOn(transport, { type: "options.list", requestId: this.#platform.randomId() });
      // Only a hidden page says so: an agent counts a socket that says nothing as watching, as before.
      if (this.#platform.visibility.current() === "hidden") this.#sendVisibility("hidden");
      if (this.#usageWanted) {
        this.#usageWanted = false;
        this.#requestUsage(transport);
      }
      const desired = this.#selectedConversation;
      const selectedStillExists = parsed.session.conversations.some(({ id }) => id === desired);
      const main = mainConversationId(parsed.session.conversations);
      const conversationId = selectedStillExists ? desired : main;
      if (conversationId !== undefined) {
        this.#selectedConversation = conversationId;
        const from = this.#resumeFrom(conversationId);
        // The door opens MiPi without a cursor. Replace its first window with a resumed
        // watch before requesting pages for gaps the resumed watch can cover itself.
        if (conversationId !== main || from !== undefined) {
          this.#dispatch({ type: "select", conversationId });
          const requestId = this.#platform.randomId();
          if (conversationId === main) connection.resumeOpen = { requestId, conversationId };
          this.#sendOn(transport, {
            type: "conversation.open",
            requestId,
            conversationId,
            ...(from === undefined ? {} : { from }),
          });
        }
      }
      // Restore the previous watch first. Replayed create/fork commands then leave the server
      // watching the newest acknowledged conversation rather than the pre-disconnect one.
      // Another build may answer now (a rollback): what it doesn't know would close the socket.
      if (!this.#capabilities.has("run.control")) this.#outbox.drop(RUN_CONTROL_COMMANDS);
      if (!this.#capabilities.has("workers")) this.#outbox.drop(WORKER_COMMANDS);
      this.#outbox.replay((command) => {
        if (
          command.type === "prompt.submit" &&
          command.images &&
          !this.#capabilities.has("chat.images")
        )
          this.#outbox.cancel(command.requestId);
        else this.#sendOn(transport, command);
      });
      this.#resubscribeDiag(transport);
    }
    if (parsed.type === "command.result") {
      const acknowledged = this.#outbox.acknowledge(parsed);
      if (
        acknowledged !== undefined &&
        parsed.ok &&
        parsed.conversationId !== undefined &&
        (acknowledged.type === "bot.create" ||
          acknowledged.type === "chat.create" ||
          acknowledged.type === "conversation.fork")
      ) {
        this.#selectedConversation = parsed.conversationId;
      }
    }
  }

  // Transcripts.

  #requestPage(
    conversationId: number,
    query: { minEntryId?: number; maxEntryId?: number; order?: "ascending" | "descending" },
    limit: number,
  ): Promise<EntryPage> {
    const transport = this.#open();
    if (transport === undefined) return Promise.reject(new Error("The session is not connected"));
    const requestId = this.#platform.randomId();
    return new Promise((resolve, reject) => {
      this.#pages.set(requestId, { resolve, reject });
      this.#sendOn(transport, {
        type: "conversation.entries",
        requestId,
        conversationId,
        ...(query.minEntryId === undefined ? {} : { minEntryId: query.minEntryId }),
        ...(query.maxEntryId === undefined ? {} : { maxEntryId: query.maxEntryId }),
        order: query.order ?? "descending",
        limit: Math.min(limit, MAX_ENTRY_PAGE),
      });
    });
  }

  #resumeFrom(conversationId: number): number | undefined {
    return this.#capabilities.has("chat.boundedHistory")
      ? this.#transcripts.get(conversationId)?.resume?.from
      : undefined;
  }

  #transcriptFor(conversationId: number): ConversationTranscript {
    let transcript = this.#transcripts.get(conversationId);
    if (transcript === undefined) {
      transcript = new ConversationTranscript((query, limit) =>
        this.#requestPage(conversationId, query, limit),
      );
      this.#transcripts.set(conversationId, transcript);
    }
    return transcript;
  }

  #showView(conversationId: number, view: ConversationView): void {
    this.#views.set(conversationId, view);
    const transcript = this.#transcriptFor(conversationId);
    const tail = transcript.newest;
    const merged = transcript.merge(view);
    if (tail !== undefined && view.before !== undefined && view.before > tail) {
      // The gap that reaches past what was known: a new one, or one that ended there and that this view widened.
      const gap = merged.items.find((item) => item.kind === "gap" && item.upTo > tail);
      if (gap?.kind === "gap")
        this.#liveGaps.set(conversationId, [...(this.#liveGaps.get(conversationId) ?? []), gap]);
    }
    this.#showMerged(conversationId, merged);
  }

  #showMerged(conversationId: number, merged: ReturnType<ConversationTranscript["merge"]>): void {
    if (
      this.#state.sending.some(
        (m) => m.conversationId === conversationId && m.images && m.state === "sent",
      )
    ) {
      this.#heldViews.set(conversationId, merged);
      return;
    }
    this.#publishView(conversationId, merged, this.#state.sending);
  }

  #imageReceipt(
    id: string,
    conversationId: number,
    submissionId: number | undefined,
    placement: number | "pending" | "terminal" | undefined,
  ) {
    const sending = this.#state.sending.flatMap((message): SendingMessage[] => {
      if (message.id !== id || message.conversationId !== conversationId) return [message];
      if (placement === "terminal") return [];
      return [
        {
          ...message,
          state: "accepted",
          submissionId,
          entryId: typeof placement === "number" ? placement : undefined,
        },
      ];
    });
    const held = this.#heldViews.get(conversationId);
    if (
      held &&
      !sending.some((m) => m.conversationId === conversationId && m.images && m.state === "sent")
    )
      this.#publishView(conversationId, held, sending);
    else {
      const snapshot = this.#state.session.snapshots[conversationId];
      this.#setSending(snapshot ? stillSending(sending, snapshot) : sending);
      this.#resolveImages(conversationId);
    }
  }

  #publishView(
    conversationId: number,
    view: ReturnType<ConversationTranscript["merge"]>,
    sending: readonly SendingMessage[],
  ) {
    this.#heldViews.delete(conversationId);
    const session = sessionReducer(this.#state.session, { type: "view", conversationId, view });
    const snapshot = session.snapshots[conversationId];
    const live = this.#liveGaps.get(conversationId);
    if (live !== undefined) {
      // A page or a search jump can shrink or split a live gap. Only its remaining portions stay eligible.
      const remaining = snapshot?.gaps.filter(({ after, upTo }) =>
        live.some((gap) => gap.after <= after && upTo <= gap.upTo),
      );
      if (remaining?.length) this.#liveGaps.set(conversationId, remaining);
      else this.#liveGaps.delete(conversationId);
    }
    this.#update({
      ...this.#state,
      session,
      sending: snapshot ? stillSending(sending, snapshot) : sending,
    });
    // A reconnect snapshot may have been held until the receipt arrived.
    if (
      this.#backfillOnPublish.delete(conversationId) &&
      snapshot?.earlier &&
      snapshot.entries.length <= 3 &&
      this.#capabilities.has("chat.boundedHistory")
    )
      this.loadEarlier(conversationId);
    this.#resolveImages(conversationId, true);
    this.#healLiveGap(conversationId);
    const waiters = this.#viewWaiters.get(conversationId);
    if (waiters !== undefined) {
      this.#viewWaiters.delete(conversationId);
      for (const { resolve } of waiters) resolve();
    }
  }

  #healLiveGap(conversationId: number): void {
    const recovery = this.#gapRecovery;
    const session = this.#state.session;
    if (
      conversationId !== session.activeConversationId ||
      !this.#capabilities.has("chat.boundedHistory") ||
      this.#open() === undefined ||
      this.#connection?.resumeOpen?.conversationId === conversationId ||
      recovery.loading.has(conversationId)
    )
      return;
    const transcript = this.#transcripts.get(conversationId);
    const gapKey = (gap: TranscriptGap) => `${conversationId}:${gap.after}:${gap.upTo}`;
    const gap = this.#liveGaps
      .get(conversationId)
      ?.findLast((candidate) => !recovery.failed.has(gapKey(candidate)));
    if (transcript === undefined || gap === undefined) return;
    recovery.loading.add(conversationId);
    transcript.fillGap(gap, BACKGROUND_CONTEXT).then(
      (view) => {
        recovery.loading.delete(conversationId);
        if (this.#gapRecovery === recovery) this.#showMerged(conversationId, view);
      },
      () => {
        recovery.loading.delete(conversationId);
        recovery.failed.add(gapKey(gap));
        // Leave this gap available for manual retry. A reconnect gets a fresh recovery set.
        if (this.#gapRecovery === recovery) this.#healLiveGap(conversationId);
      },
    );
  }

  // Commands: arrow fields, so a view can pass them on as stable callbacks.

  #send(command: ClientCommand): boolean {
    const transport = this.#open();
    if (transport === undefined) {
      this.#dispatch({ type: "error", message: "The session is not connected" });
      return false;
    }
    this.#dispatch({ type: "clear-error" });
    this.#sendOn(transport, command);
    return true;
  }

  #sendRetriable(
    command: RetriableCommand,
    complete?: (accepted: boolean, result?: CommandResult) => void,
  ): boolean {
    this.#outbox.enqueue(command, complete);
    if (this.#send(command)) return true;
    this.#outbox.cancel(command.requestId);
    return false;
  }

  readonly openConversation = (conversationId: number): void => {
    // A switch by hand ends a jump still on its way.
    this.#jumpToken += 1;
    this.#setJump(undefined);
    this.#select(conversationId);
  };

  /** Switches the open conversation, leaving any jump as it is: the open's request id, or undefined unsent. */
  #select(conversationId: number): string | undefined {
    this.#selectedConversation = conversationId;
    this.#dispatch({ type: "select", conversationId });
    const requestId = this.#platform.randomId();
    const from = this.#resumeFrom(conversationId);
    return this.#send({
      type: "conversation.open",
      requestId,
      conversationId,
      ...(from === undefined ? {} : { from }),
    })
      ? requestId
      : undefined;
  }

  // Message search and jumping to a message (MIPI-132).

  #setJump(jump: JumpTarget | undefined): void {
    if (jump !== this.#state.jump) this.#update({ ...this.#state, jump });
  }

  /**
   * Searches message text across the owner's conversations (`history.search`). Only the newest search's answer
   * counts: an older one still on its way resolves `superseded`. Fails at once offline or on an agent without the
   * capability, and on a close while it waits.
   */
  readonly searchHistory = (
    query: string,
    includeArchived: boolean,
  ): Promise<HistorySearchOutcome> => {
    const text = query.trim();
    if (text.length === 0 || text.length > MAX_HISTORY_QUERY_CHARACTERS) {
      return Promise.resolve({
        kind: "failed",
        message: `Search for 1 to ${MAX_HISTORY_QUERY_CHARACTERS} characters.`,
      });
    }
    // The agent's own rule (`parseClientCommand`): sent anyway, such text would close the connection.
    if (text.includes("\0") || /[\uD800-\uDFFF]/u.test(text)) {
      return Promise.resolve({
        kind: "failed",
        message: "That text has characters MiPi can't search for.",
      });
    }
    const transport = this.#open();
    if (transport === undefined)
      return Promise.resolve({ kind: "failed", message: SEARCH_OFFLINE });
    if (!this.#capabilities.has("history.search")) {
      return Promise.resolve({ kind: "failed", message: SEARCH_UNAVAILABLE });
    }
    const requestId = this.#platform.randomId();
    this.#searchRequest = requestId;
    return new Promise((resolve) => {
      this.#searches.set(requestId, resolve);
      try {
        this.#sendOn(transport, {
          type: "history.search",
          requestId,
          query: text,
          ...(includeArchived ? { includeArchived: true } : {}),
        });
      } catch {
        this.#searches.delete(requestId);
        if (this.#searchRequest === requestId) this.#searchRequest = undefined;
        resolve({ kind: "failed", message: SEARCH_CLOSED });
      }
    });
  };

  #failViewWaiters(conversationId: number, error: Error): void {
    const waiters = this.#viewWaiters.get(conversationId);
    this.#viewWaiters.delete(conversationId);
    for (const { reject } of waiters ?? []) reject(error);
  }

  /**
   * The conversation's view: the next one to arrive when `fresh` (a switch just asked for it, and one held from an
   * earlier visit may be stale), else the one held, if any.
   */
  #viewOf(conversationId: number, fresh: boolean): Promise<void> {
    if (!fresh && this.#views.has(conversationId) && this.#transcripts.has(conversationId)) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiters = this.#viewWaiters.get(conversationId) ?? [];
      waiters.push({ resolve, reject });
      this.#viewWaiters.set(conversationId, waiters);
    });
  }

  #holds(conversationId: number, entryId: number): boolean {
    return (
      this.#state.session.snapshots[conversationId]?.entries.some(({ id }) => id === entryId) ===
      true
    );
  }

  /**
   * Opens a conversation at one message (a search hit): switches to it (an archived one opens read-only), and when
   * the message isn't loaded, loads the entries around it into the transcript, leaving a gap up to the newest ones.
   * `jump` says when the transcript can scroll to it, or that the conversation no longer has it.
   */
  readonly openEntry = async (conversationId: number, entryId: number): Promise<void> => {
    const token = ++this.#jumpToken;
    const current = (): boolean => token === this.#jumpToken;
    this.#setJump({ conversationId, entryId, status: "loading" });
    let fresh = false;
    if (this.#selectedConversation !== conversationId) {
      const requestId = this.#select(conversationId);
      if (requestId === undefined) {
        // Offline: `#send` put that on the error line. Nothing is waiting.
        this.#setJump(undefined);
        return;
      }
      this.#jumpOpen = { requestId, conversationId };
      fresh = true;
    }
    try {
      await this.#viewOf(conversationId, fresh);
      if (!current()) return;
      if (this.#holds(conversationId, entryId)) {
        this.#setJump({ conversationId, entryId, status: "ready" });
        return;
      }
      const [upTo, after] = await Promise.all([
        this.#requestPage(
          conversationId,
          { maxEntryId: entryId, order: "descending" },
          JUMP_RADIUS + 1,
        ),
        this.#requestPage(
          conversationId,
          { minEntryId: entryId + 1, order: "ascending" },
          JUMP_RADIUS,
        ),
      ]);
      if (!current()) return;
      // One past the radius only says whether the transcript goes on before the window: it is the entry just before.
      const lookahead = upTo.items.length > JUMP_RADIUS ? upTo.items[JUMP_RADIUS] : undefined;
      const older = upTo.items.slice(0, JUMP_RADIUS).reverse();
      if (!older.some(({ id }) => id === entryId)) {
        this.#setJump({ conversationId, entryId, status: "missing" });
        return;
      }
      const live = this.#views.get(conversationId);
      const transcript = this.#transcripts.get(conversationId);
      if (live === undefined || transcript === undefined) return;
      // pi-ledger L22: a window below the one the watch keeps is merged as a view of its own. Pi Durable's transcript
      // holds it with a gap up to the entries it had, and keeps `resume` and the tail; its docs and record are the live
      // view's, since the merged view counts as the last one until the next live view arrives.
      const view = transcript.merge({
        conversation: live.conversation,
        docs: live.docs,
        entries: [...older, ...after.items],
        ...(lookahead === undefined ? {} : { before: lookahead.id }),
      });
      this.#showMerged(conversationId, view);
      this.#setJump({
        conversationId,
        entryId,
        status: this.#holds(conversationId, entryId) ? "ready" : "missing",
      });
    } catch (error) {
      if (!current()) return;
      this.#setJump(undefined);
      this.#dispatch({
        type: "error",
        message: error instanceof Error ? error.message : "That message couldn't be opened.",
      });
    }
  };

  /** The transcript scrolled to the message, or the notice was seen: the jump is over. */
  readonly clearJump = (): void => {
    this.#jumpToken += 1;
    this.#setJump(undefined);
  };

  /** Changes a conversation's model, thinking effort, compaction or toolkit from its next request. */
  readonly configureConversation = (
    conversationId: number,
    change: ConversationChange,
  ): Promise<MutationResult> =>
    this.#mutate(
      {
        type: "conversation.configure",
        requestId: this.#platform.randomId(),
        conversationId,
        ...change,
      },
      null,
    );

  /** Changes the daily round and spend caps (MIPI-180). The usage shown follows from the result. */
  readonly updateDailyCaps = (change: DailyCapsChange): Promise<MutationResult> =>
    this.#mutate(
      { type: "usage.caps.update", requestId: this.#platform.randomId(), ...change },
      USAGE_CONFIGURE,
    );

  /** The agent's defaults: model, thinking effort and compaction. Null clears a saved one. */
  readonly updateSettings = (patch: ModelDefaultsPatch): Promise<MutationResult> =>
    this.#mutate({ type: "settings.update", requestId: this.#platform.randomId(), ...patch });

  /** Adds or replaces one provider's non-secret settings. Its API key goes through `providerKeyApi`, never here. */
  readonly saveProvider = (
    provider: ProviderSetting,
    expectedProvider?: ProviderSetting | null,
  ): Promise<MutationResult> =>
    this.#mutate({
      type: "provider.save",
      requestId: this.#platform.randomId(),
      provider,
      ...(expectedProvider === undefined ? {} : { expectedProvider }),
    });

  readonly deleteProvider = (providerId: string): Promise<MutationResult> =>
    this.#mutate({ type: "provider.delete", requestId: this.#platform.randomId(), providerId });

  readonly saveModel = (model: ModelSetting): Promise<MutationResult> =>
    this.#mutate({ type: "model.save", requestId: this.#platform.randomId(), model });

  readonly deleteModel = (provider: string, modelId: string): Promise<MutationResult> =>
    this.#mutate({
      type: "model.delete",
      requestId: this.#platform.randomId(),
      provider,
      modelId,
    });

  /**
   * Sends a settings command and resolves with its result. Not retried: each is a whole replacement the owner can
   * send again, and a closed connection settles it as not done. The settings commands need a capability: `models.configure`, unless
   * the caller names another.
   */
  #mutate(
    command: SettingsCommand | Extract<ClientCommand, { readonly type: "conversation.configure" }>,
    needs: typeof MODELS_CONFIGURE | typeof USAGE_CONFIGURE | null = MODELS_CONFIGURE,
  ): Promise<MutationResult> {
    if (needs !== null && !this.#capabilities.has(needs.capability)) {
      return Promise.resolve({ ok: false, message: needs.missing });
    }
    // A settings command reports only to its form. A bot's configure also keeps the session's error line, as before.
    const sessionError = !SETTINGS_COMMANDS.has(command.type);
    const transport = this.#open();
    if (transport === undefined) {
      if (sessionError) this.#dispatch({ type: "error", message: "The session is not connected" });
      return Promise.resolve({ ok: false, message: "The session is not connected" });
    }
    if (sessionError) this.#dispatch({ type: "clear-error" });
    return new Promise((resolve) => {
      this.#mutations.set(command.requestId, (result, options) => {
        // Legacy options on the wire do not carry provider settings.
        const saved =
          command.type === "provider.save" && options !== undefined && "providerConfig" in options
            ? options.providerConfig?.providers.find(({ id }) => id === command.provider.id)
            : undefined;
        resolve(result.ok && saved !== undefined ? { ok: true, providerSetting: saved } : result);
      });
      try {
        this.#sendOn(transport, command);
      } catch {
        // As `decideApproval`: a send that throws settles as not done, and leaves nothing waiting.
        this.#mutations.delete(command.requestId);
        resolve({ ok: false, message: SETTINGS_CONNECTION_CLOSED });
      }
    });
  }

  #createConversation(
    command: Extract<RetriableCommand, { type: "bot.create" | "chat.create" }>,
    onRefusal?: CreationRefusal,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        if (
          !this.#sendRetriable(command, (accepted, result) => {
            // The session reducer has already reported this exact refusal. Consume it only when a form accepts it.
            if (result?.ok === false && onRefusal?.(result.error.message)) {
              this.clearError(result.error.message);
            }
            resolve(accepted);
          })
        ) {
          const message = "The session is not connected";
          if (onRefusal?.(message)) this.clearError(message);
          resolve(false);
        }
      } catch (error) {
        this.#outbox.cancel(command.requestId);
        const message = error instanceof Error ? error.message : String(error);
        if (!onRefusal?.(message)) this.#dispatch({ type: "error", message });
        resolve(false);
      }
    });
  }

  readonly createBot = (
    bot: {
      readonly name: string;
      readonly purpose: string;
      readonly profile: string;
    },
    onRefusal?: CreationRefusal,
  ): Promise<boolean> =>
    this.#createConversation(
      { type: "bot.create", requestId: this.#platform.randomId(), ...bot },
      onRefusal,
    );

  /** Opens a side chat of the owner's own, under no bot (MIPI-136). */
  readonly createSideChat = (name: string, onRefusal?: CreationRefusal): Promise<boolean> =>
    this.#createConversation(
      { type: "chat.create", requestId: this.#platform.randomId(), name },
      onRefusal,
    );

  readonly renameBot = (conversationId: number, name: string): void => {
    this.#send({ type: "bot.rename", requestId: this.#platform.randomId(), conversationId, name });
  };

  readonly archiveBot = (conversationId: number): void => {
    // Archiving is idempotent on the agent (an archived one archives nothing), so a plain send is enough.
    this.#send({ type: "bot.archive", requestId: this.#platform.randomId(), conversationId });
  };

  /**
   * Sets a bot's look in the web door (MIPI-39), or with null puts the default back. A plain send: the agent's
   * `bot.marks` brings every tab the result, and a refusal shows on the session's error line.
   */
  readonly setBotMark = (conversationId: number, look: BotLook | null): void => {
    if (!this.#capabilities.has(BOT_MARKS_CAPABILITY)) return;
    this.#send({ type: "bot.mark", requestId: this.#platform.randomId(), conversationId, look });
  };

  readonly restoreBot = (conversationId: number): void => {
    // Restoring is idempotent on the agent (a live one restores nothing), so a plain send is enough.
    this.#send({ type: "bot.restore", requestId: this.#platform.randomId(), conversationId });
  };

  readonly forkConversation = (conversationId: number, entryId: number): void => {
    this.#sendRetriable({
      type: "conversation.fork",
      requestId: this.#platform.randomId(),
      conversationId,
      entryId,
    });
  };

  readonly clearError = (message?: string): void => {
    if (message === undefined || this.#state.session.error === message)
      this.#dispatch({ type: "clear-error" });
  };

  // Drafts and sending (MIPI-129).

  #setDrafts(drafts: Drafts): void {
    if (drafts !== this.#state.drafts) this.#update({ ...this.#state, drafts });
  }

  #setSending(sending: readonly SendingMessage[]): void {
    if (sending !== this.#state.sending) this.#update({ ...this.#state, sending });
  }

  #markSending(id: string, state: SendingMessage["state"]): void {
    this.#setSending(
      this.#state.sending.map((message) => (message.id === id ? { ...message, state } : message)),
    );
  }

  #dropSending(drop: (message: SendingMessage) => boolean): void {
    if (this.#state.sending.some(drop)) {
      this.#setSending(this.#state.sending.filter((message) => !drop(message)));
    }
  }

  /** A conversation's messages the agent doesn't have go back to its draft, with `failed`, one it refused. */
  #returnUnsent(conversationId: number, failed?: string): void {
    const back = this.#state.sending.filter(
      (message) =>
        message.conversationId === conversationId &&
        (message.state === "waiting" || message.id === failed),
    );
    if (back.length === 0) return;
    this.#update({
      ...this.#state,
      pictures: returnedImages(this.#state.pictures, conversationId, back),
      drafts: withReturned(
        this.#state.drafts,
        conversationId,
        back.map(({ text }) => text).filter(Boolean),
      ),
      sending: this.#state.sending.filter((message) => !back.includes(message)),
    });
  }

  readonly setDraft = (conversationId: number, text: string): void =>
    this.#setDrafts(withDraft(this.#state.drafts, conversationId, text));

  /** Puts text in a conversation's draft, keeping what is typed there. */
  readonly addToDraft = (conversationId: number, text: string): void =>
    this.#setDrafts(withReturned(this.#state.drafts, conversationId, [text]));

  readonly setPictures = (id: number, images: readonly Attachment[]) => {
    const pictures = new Map(this.#state.pictures);
    if (images.length) pictures.set(id, images);
    else pictures.delete(id);
    this.#update({ ...this.#state, pictures });
  };
  /**
   * Sends a conversation's draft: it leaves the composer and shows in the chat at once, and comes back to the draft if
   * the agent refuses it. Returns false, changing nothing, when there is nothing to send or it can't be sent.
   */
  readonly sendDraft = (
    conversationId: number,
    options: { readonly mode?: PromptMode } = {},
  ): boolean => {
    if (this.#state.stopping.has(conversationId)) return false;
    const text = (this.#state.drafts.get(conversationId) ?? "").trim();
    const images = this.#state.pictures.get(conversationId);
    if (
      images &&
      (!this.#capabilities.has("chat.images") ||
        images.length > MAX_FILES ||
        images.reduce((n, p) => n + decodedLength(p.data), 0) > MAX_UPLOAD)
    )
      return false;
    if ((!images && text.length === 0) || this.#open() === undefined) return false;
    if (text.length > MAX_PROMPT_CHARACTERS) {
      this.#dispatch({
        type: "error",
        message: `A message can't be longer than ${MAX_PROMPT_CHARACTERS.toLocaleString("en-US")} characters.`,
      });
      return false;
    }
    const snapshot = this.#state.session.snapshots[conversationId];
    const mode = this.#capabilities.has("run.control")
      ? (options.mode ?? (snapshot?.live?.active === true ? "steer" : undefined))
      : undefined;
    const message = sendingMessage(this.#platform.randomId(), conversationId, text, snapshot);
    this.#update({
      ...this.#state,
      drafts: withDraft(this.#state.drafts, conversationId, ""),
      pictures: new Map([...this.#state.pictures].filter(([id]) => id !== conversationId)),
      sending: [...this.#state.sending, { ...message, mode, ...(images ? { images } : {}) }],
    });
    void this.#submitNext();
    return true;
  };

  async #submitNext(): Promise<void> {
    if (this.#submitting) return;
    this.#submitting = true;
    try {
      for (;;) {
        const next = this.#state.sending.find(({ state }) => state === "waiting");
        if (next === undefined) return;
        this.#markSending(next.id, "sent");
        if (next.images) {
          const accepted =
            this.#capabilities.has("chat.images") &&
            (await new Promise<boolean>((resolve) => {
              this.#sendRetriable(
                {
                  type: "prompt.submit",
                  requestId: next.id,
                  conversationId: next.conversationId,
                  content: next.text,
                  images: next.images,
                  ...(next.mode !== undefined && this.#capabilities.has("run.control")
                    ? { mode: next.mode }
                    : {}),
                },
                (ok, result) => {
                  if (
                    ok &&
                    result?.ok &&
                    result.submissionId !== undefined &&
                    result.placement === "pending"
                  ) {
                    this.#pendingImages.set(next.id, {
                      conversationId: next.conversationId,
                      submissionId: result.submissionId,
                    });
                  }
                  if (ok && result?.ok)
                    this.#imageReceipt(
                      next.id,
                      next.conversationId,
                      result.submissionId,
                      result.placement,
                    );
                  resolve(ok);
                },
              );
            }));
          if (!accepted) {
            this.#returnUnsent(next.conversationId, next.id);
            const held = this.#heldViews.get(next.conversationId);
            if (held) this.#publishView(next.conversationId, held, this.#state.sending);
          }
          continue;
        }
        if (!(await this.submitPrompt(next.conversationId, next.text, { mode: next.mode }))) {
          // Refused, or given up with the connection: it goes back, with what was to follow it there.
          this.#returnUnsent(next.conversationId, next.id);
          continue;
        }
        this.#markSending(next.id, "accepted");
        this.#platform.setTimeout(
          () => this.#dropSending(({ id }) => id === next.id),
          SENDING_SETTLE_MS,
        );
      }
    } finally {
      this.#submitting = false;
    }
  }

  readonly setTyping = (conversationId: number, typing: boolean): void => {
    const transport = this.#open();
    if (transport === undefined) return;
    this.#sendOn(transport, { type: "presence.typing", conversationId, typing });
  };

  readonly submitPrompt = (
    conversationId: number,
    content: string,
    { mode }: { readonly mode?: PromptMode } = {},
  ): Promise<boolean> => {
    if (content.trim().length === 0) {
      this.#dispatch({ type: "error", message: "A prompt must contain text" });
      return Promise.resolve(false);
    }
    if (content.length > MAX_PROMPT_CHARACTERS) {
      this.#dispatch({
        type: "error",
        message: `A prompt cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters`,
      });
      return Promise.resolve(false);
    }
    if (this.#outbox.has("prompt.submit")) {
      throw new Error("A prompt submission is already pending");
    }
    const command = {
      type: "prompt.submit",
      requestId: this.#platform.randomId(),
      conversationId,
      content,
      // An agent without run control would queue it anyway: send it the frame it knows.
      ...(mode !== undefined && this.#capabilities.has("run.control") ? { mode } : {}),
    } satisfies Extract<ClientCommand, { readonly type: "prompt.submit" }>;
    return new Promise((resolve) => {
      this.#sendRetriable(command, (accepted) => resolve(accepted));
    });
  };

  /**
   * Stops a conversation's run (MIPI-71). Retried after a reconnect under the same request id, so the withdrawn messages
   * aren't lost with the connection and a newer run isn't stopped. The caller puts them back in that conversation's
   * draft, beside what is typed there.
   */
  readonly stopConversation = async (conversationId: number): Promise<StopResult> => {
    const result = await this.#runControl({
      type: "conversation.stop",
      requestId: this.#platform.randomId(),
      conversationId,
    });
    return result.ok ? { ok: true, withdrawn: result.result.withdrawn ?? [] } : result;
  };

  /** Sends a queued web message now, as a steer (MIPI-71): for a `QueuedInput` that is `withdrawable`. */
  readonly steerQueued = async (
    conversationId: number,
    submissionId: number,
  ): Promise<DecisionResult> => {
    const result = await this.#runControl({
      type: "queued.steer",
      requestId: this.#platform.randomId(),
      conversationId,
      submissionId,
    });
    return result.ok ? { ok: true } : result;
  };

  /**
   * The composer's Stop: the messages it withdraws go back to that conversation's draft, which may not be the open one.
   * A failure shows on the session's error line. True once the agent took the stop.
   */
  readonly stopRun = async (conversationId: number): Promise<boolean> => {
    if (this.#state.stopping.has(conversationId)) return false;
    return this.#stopping(conversationId, () => {
      this.#returnUnsent(conversationId);
      return this.stopConversation(conversationId);
    });
  };

  /**
   * The strip's Stop (MIPI-157 PR 4): ends everything the parent has open on the bot. The owner's unread messages there
   * go back to that bot's draft when its run was stopped. A failure shows on the session's error line.
   */
  readonly stopWorker = async (parentId: number, conversationId: number): Promise<boolean> => {
    const pressed = `${parentId}:${conversationId}`;
    if (this.#workerStops.has(pressed)) return false;
    const stop = async (): Promise<StopResult> => {
      const result = await this.#runControl({
        type: "worker.stop",
        requestId: this.#platform.randomId(),
        conversationId,
        parentId,
      });
      if (!result.ok) return result;
      const withdrawn = result.result.withdrawn ?? [];
      return { ok: true, withdrawn, kept: withdrawn.length === 0 };
    };
    // Work that only waits is taken out, and the bot goes on with what it is doing: nothing there is stopping. Also while
    // the bot itself is being stopped, or this work would start once that is done.
    const queued = this.#state.workers.some(
      (worker) =>
        worker.conversationId === conversationId &&
        worker.parentId === parentId &&
        worker.activity.kind === "queued",
    );
    if (!queued && this.#state.stopping.has(conversationId)) return false;
    this.#workerStops.add(pressed);
    try {
      return await (queued
        ? this.#takeBack(conversationId, stop)
        : this.#stopping(conversationId, stop));
    } finally {
      this.#workerStops.delete(pressed);
    }
  };

  /** Runs a Stop with the conversation marked as stopping, for every view of it. */
  async #stopping(conversationId: number, stop: () => Promise<StopResult>): Promise<boolean> {
    this.#update({
      ...this.#state,
      stopping: new Set([...this.#state.stopping, conversationId]),
    });
    try {
      return await this.#takeBack(conversationId, stop);
    } finally {
      // An idle view can arrive before the stop receipt. Keep sends blocked until its
      // withdrawn drafts and image receipts have been reconciled.
      this.#update({
        ...this.#state,
        stopping: new Set([...this.#state.stopping].filter((id) => id !== conversationId)),
      });
    }
  }

  /** Runs a Stop, and puts the messages it withdrew back in that conversation's draft. */
  async #takeBack(conversationId: number, stop: () => Promise<StopResult>): Promise<boolean> {
    const sent = stop();
    const hadImages =
      [...this.#pendingImages.values()].some((p) => p.conversationId === conversationId) ||
      this.#state.sending.some(
        (m) => m.conversationId === conversationId && m.images && m.state === "accepted",
      ) ||
      this.#state.session.snapshots[conversationId]?.queued.some(
        (q) => q.withdrawable && q.imageCount,
      );
    const result = await sent;
    if (!result.ok) {
      this.#dispatch({ type: "error", message: result.message });
      return false;
    }
    // Nothing withdrawn by the strip's Stop: its run may go on, and so do the messages on their way there.
    if (result.kept === true) return true;
    for (const [id, pending] of this.#pendingImages)
      if (pending.conversationId === conversationId) this.#pendingImages.delete(id);
    this.#dropSending(
      (message) => message.conversationId === conversationId && message.state === "accepted",
    );
    this.#setDrafts(
      withReturned(this.#state.drafts, conversationId, result.withdrawn.filter(Boolean)),
    );
    if (hadImages && result.withdrawn.length)
      this.#dispatch({
        type: "error",
        message: "Reattach images before resending stopped messages.",
      });
    return true;
  }

  /** A queued message's Send now. A failure shows on the session's error line. */
  readonly sendNow = async (conversationId: number, submissionId: number): Promise<void> => {
    if (this.#state.stopping.has(conversationId)) return;
    const result = await this.steerQueued(conversationId, submissionId);
    if (!result.ok) this.#dispatch({ type: "error", message: result.message });
  };

  #runControl(
    command: Extract<
      RetriableCommand,
      { readonly type: "conversation.stop" | "worker.stop" | "queued.steer" }
    >,
  ): Promise<
    | { readonly ok: true; readonly result: Extract<CommandResult, { readonly ok: true }> }
    | Extract<DecisionResult, { readonly ok: false }>
  > {
    if (this.#open() === undefined) {
      return Promise.resolve({ ok: false, message: RUN_CONTROL_OFFLINE });
    }
    if (!this.#capabilities.has(command.type === "worker.stop" ? "workers" : "run.control")) {
      return Promise.resolve({ ok: false, message: RUN_CONTROL_UNAVAILABLE });
    }
    return new Promise((resolve) => {
      this.#sendRetriable(command, (_accepted, result) => {
        if (result === undefined) {
          // Given up on an open connection: another build answers now, and it doesn't know the command.
          const message = this.#open() === undefined ? RUN_CONTROL_CLOSED : RUN_CONTROL_UNAVAILABLE;
          resolve({ ok: false, message });
        } else if (result.ok) resolve({ ok: true, result });
        else resolve({ ok: false, message: result.error.message });
      });
    });
  }

  readonly decideApproval = (
    approvalId: string,
    decision: ApprovalDecision,
    note?: string,
    choice?: string,
  ): Promise<DecisionResult> => {
    const transport = this.#open();
    if (transport === undefined) {
      return Promise.resolve({ ok: false, message: "The session is not connected." });
    }
    if (!this.#capabilities.has("approvals")) {
      return Promise.resolve({ ok: false, message: APPROVALS_UNAVAILABLE });
    }
    const requestId = this.#platform.randomId();
    const trimmedNote = note?.trim();
    return new Promise((resolve) => {
      this.#decisions.set(requestId, resolve);
      try {
        this.#sendOn(transport, {
          type: "approval.decide",
          requestId,
          approvalId,
          decision,
          ...(trimmedNote ? { note: trimmedNote } : {}),
          ...(choice === undefined ? {} : { choice }),
        });
      } catch {
        this.#decisions.delete(requestId);
        resolve({ ok: false, message: APPROVAL_CONNECTION_CLOSED });
      }
    });
  };

  /** The owner's yes or no to calls on a chat's list. Refused (answered elsewhere, timed out), it says why. */
  readonly answerHeld = (
    ids: readonly string[],
    decision: ApprovalDecision,
  ): Promise<DecisionResult> => {
    const transport = this.#open();
    if (transport === undefined) {
      return Promise.resolve({ ok: false, message: "The session is not connected." });
    }
    if (!this.#capabilities.has("actions.held")) {
      return Promise.resolve({ ok: false, message: HELD_UNAVAILABLE });
    }
    const requestId = this.#platform.randomId();
    return new Promise((resolve) => {
      this.#decisions.set(requestId, resolve);
      try {
        this.#sendOn(transport, { type: "held.answer", requestId, ids, decision });
      } catch {
        this.#decisions.delete(requestId);
        resolve({ ok: false, message: APPROVAL_CONNECTION_CLOSED });
      }
    });
  };

  /**
   * Reads the usage (`usage.read`), which can ask providers over HTTP: only when a view wants it, never by itself. Does
   * nothing while disconnected or on an agent without usage. On a socket that just opened, the agent's capabilities
   * aren't known yet, so the read waits for its first snapshot.
   */
  readonly refreshUsage = (): void => {
    const transport = this.#open();
    if (transport === undefined) return;
    if (this.#capabilities.has("usage")) this.#requestUsage(transport);
    else if (this.#connection?.conversationOpened === false) this.#usageWanted = true;
    else return;
    this.#update({ ...this.#state, usageLoading: true, usageError: undefined });
  };

  /** The view that wanted usage is gone: a read still waiting for a snapshot isn't sent. One in flight still lands. */
  readonly leaveUsage = (): void => {
    if (this.#usageWanted) this.#cancelUsage();
  };

  /**
   * Starts the live tail (`diag.subscribe`), or catches up while it runs: `after` asks only for what came since. It is
   * asked for again after a reconnect, from the newest event held, until `unsubscribeDiag`.
   */
  readonly subscribeDiag = (
    query: { readonly limit?: number; readonly after?: number } = {},
  ): void => {
    this.#diagWanted = true;
    const transport = this.#open();
    // Not connected, or no snapshot has said the agent has diagnostics yet: the session's snapshot subscribes, if
    // the agent has them (`#resubscribeDiag`).
    if (transport === undefined || !this.#capabilities.has("diagnostics")) return;
    this.#sendOn(transport, {
      type: "diag.subscribe",
      requestId: this.#platform.randomId(),
      ...(query.after === undefined ? {} : { after: query.after }),
      // A catch-up (`after`) takes everything since, up to the agent's own cap, unless a limit is given.
      ...(query.after === undefined
        ? { limit: query.limit ?? DEFAULT_DIAG_TAIL }
        : query.limit === undefined
          ? {}
          : { limit: query.limit }),
    });
  };

  /** Stops the live tail. */
  readonly unsubscribeDiag = (): void => {
    this.#diagWanted = false;
    this.#diagLive = false;
    this.#dispatchDiag({ type: "stopped" });
    const transport = this.#open();
    // An agent without diagnostics was never subscribed, and may not know the command.
    if (transport === undefined || !this.#capabilities.has("diagnostics")) return;
    this.#sendOn(transport, { type: "diag.unsubscribe", requestId: this.#platform.randomId() });
  };

  /** Loads the page of the transcript before the oldest entry loaded. */
  readonly loadEarlier = (conversationId: number): void => {
    const transcript = this.#transcripts.get(conversationId);
    if (transcript === undefined) return;
    transcript.loadEarlier(BACKGROUND_CONTEXT).then(
      (view) => this.#showMerged(conversationId, view),
      (error: Error) => this.#dispatch({ type: "error", message: error.message }),
    );
  };

  /** Loads the next page of entries missing in `gap`. */
  readonly fillGap = (conversationId: number, gap: TranscriptGap): void => {
    const transcript = this.#transcripts.get(conversationId);
    if (transcript === undefined) return;
    transcript.fillGap(gap, BACKGROUND_CONTEXT).then(
      (view) => this.#showMerged(conversationId, view),
      (error: Error) => this.#dispatch({ type: "error", message: error.message }),
    );
  };
}

function returnedImages(
  current: ReadonlyMap<number, readonly Attachment[]>,
  id: number,
  back: readonly SendingMessage[],
) {
  const restored = back.flatMap((m) => m.images ?? []);
  return restored.length
    ? new Map(current).set(id, [...restored, ...(current.get(id) ?? [])])
    : current;
}
