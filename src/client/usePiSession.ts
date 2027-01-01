import type { Attachment } from "../lib/chat-images.ts";
/**
 * The React side of the web session (COD-245): a `SessionClient` (`session/session-client.ts`) on the web's
 * transport and platform, read with `useSyncExternalStore`. The connection, outbox, paging, usage reads and
 * diagnostics tail all live in the client; this only binds it to a component's lifetime.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  ApprovalDecision,
  ApprovalSummary,
  BotLook,
  ConnectionStatus,
  ConversationSummary,
  ModelDefaultsPatch,
  ModelSetting,
  Options,
  ProviderSetting,
  PromptMode,
  SessionHolds,
  TaskGraph,
  DailyCapsChange,
  UsageReadout,
  PlanSummary,
  WorkerSummary,
} from "../protocol.ts";
import { webPlatform } from "./platform/web.ts";
import { connectWebTransport } from "./platform/web-transport.ts";
import type { DiagState } from "./session/diag-buffer.ts";
import type { Drafts } from "./session/drafts.ts";
import type { Platform } from "./session/platform.ts";
import {
  type ConversationChange,
  type CreationRefusal,
  type DecisionResult,
  type HistorySearchOutcome,
  type JumpTarget,
  type MutationResult,
  SessionClient,
} from "./session/session-client.ts";
import type { SendingMessage } from "./session/sending.ts";
import type { ConversationSnapshot, TranscriptGap } from "./session/session-state.ts";
import { stoppingConversations } from "./session/stopping.ts";
import type { ConnectTransport } from "./session/transport.ts";

export interface PiSession {
  readonly status: ConnectionStatus;
  /**
   * What the agent advertised beyond chat (COD-246, `CORE_CAPABILITIES` and extensions'). A panel whose capability is
   * absent isn't shown, and its requests aren't sent: an older agent, or one with the feature off, never sees them.
   */
  readonly capabilities: ReadonlySet<string>;
  readonly conversations: readonly ConversationSummary[];
  /** Each bot's look in the web door (MIPI-39), by conversation id; a bot without one keeps the default. */
  readonly marks: ReadonlyMap<number, BotLook>;
  readonly activeConversationId: number | undefined;
  readonly activeConversation: ConversationSnapshot | undefined;
  readonly activity: TaskGraph | undefined;
  /** What holds MiPi now (paused, the spend cap, a provider's limit), from the session snapshot alone. */
  readonly holds: SessionHolds | undefined;
  readonly error: string | undefined;
  /** The models and profiles the pickers offer; undefined until the server sent them. */
  readonly options: Options | undefined;
  /** The last usage readout (M9), for Settings → Usage; undefined until `refreshUsage` brought one. */
  readonly usage: UsageReadout | undefined;
  readonly usageLoading: boolean;
  readonly usageError: string | undefined;
  /** Reads the usage now. Nothing else does: the session never reads it by itself. */
  refreshUsage(): void;
  /** Settings → Usage closed: a read not sent yet is dropped. */
  leaveUsage(): void;
  readonly approvals: readonly ApprovalSummary[];
  decideApproval(
    approvalId: string,
    decision: ApprovalDecision,
    note?: string,
    choice?: string,
  ): Promise<DecisionResult>;
  /** The diagnostic events and health Settings → Diagnostics shows (COD-236), kept apart from the transcript's state. */
  readonly diag: DiagState;
  /**
   * Starts the live tail (`diag.subscribe`), or catches up while it runs: `after` asks only for what came since. It is
   * asked for again after a reconnect, from the newest event held, until `unsubscribeDiag`.
   */
  subscribeDiag(query?: { readonly limit?: number; readonly after?: number }): void;
  /** Stops the live tail. */
  unsubscribeDiag(): void;
  /** Switches a conversation's model, thinking effort, compaction or tool profile from its next request. */
  configureConversation(
    conversationId: number,
    change: ConversationChange,
  ): Promise<MutationResult>;
  /** Settings → Models & Providers (COD-273), behind `models.configure`. Each resolves with the agent's answer. */
  updateSettings(patch: ModelDefaultsPatch): Promise<MutationResult>;
  /** Settings → Usage's daily caps (MIPI-180), behind `usage.configure`. */
  updateDailyCaps(change: DailyCapsChange): Promise<MutationResult>;
  saveProvider(
    provider: ProviderSetting,
    expectedProvider?: ProviderSetting | null,
  ): Promise<MutationResult>;
  deleteProvider(providerId: string): Promise<MutationResult>;
  saveModel(model: ModelSetting): Promise<MutationResult>;
  deleteModel(provider: string, modelId: string): Promise<MutationResult>;
  openConversation(conversationId: number): void;
  /** Makes a purpose bot and opens it. Resolves with whether the agent accepted it (a name may be taken). */
  createBot(
    bot: {
      readonly name: string;
      readonly purpose: string;
      readonly profile: string;
      /** Its look (MIPI-225), saved with it. Only for an agent with `bot.avatars`. */
      readonly look?: BotLook;
    },
    onRefusal?: CreationRefusal,
  ): Promise<boolean>;
  /** Opens a side chat of the owner's own, under no bot (MIPI-136). */
  createSideChat(name: string, onRefusal?: CreationRefusal): Promise<boolean>;
  renameBot(conversationId: number, name: string): void;
  /** Archives a purpose bot with its cobots, or one cobot (COD-233) or side chat (MIPI-136) alone. Never MiPi. */
  archiveBot(conversationId: number): void;
  /**
   * Restores an archived bot (with its cobots), a cobot under a live bot, a side chat, or a chat from before bots
   * (COD-201), which comes back as a side chat (MIPI-136).
   */
  restoreBot(conversationId: number): void;
  /** Sets a bot's look (`bot.marks`), or with null puts the default back. */
  setBotMark(conversationId: number, look: BotLook | null): void;
  forkConversation(conversationId: number, entryId: number): void;
  setTyping(conversationId: number, typing: boolean): void;
  /** One unsent text per conversation, in memory (MIPI-129). */
  readonly pictures?: ReadonlyMap<number, readonly Attachment[]>;
  setPictures?(id: number, images: readonly Attachment[]): void;
  readonly drafts: Drafts;
  /** Messages shown before the agent's own copy arrives. */
  readonly sending: readonly SendingMessage[];
  setDraft(conversationId: number, text: string): void;
  /** Adds text to a conversation's draft, keeping what is typed there. */
  addToDraft(conversationId: number, text: string): void;
  /** Sends the conversation's draft; false when there is nothing to send or it can't be sent. */
  sendDraft(conversationId: number, options?: { readonly mode?: PromptMode }): boolean;
  /** The conversations being stopped, from this tab or anywhere (`session/stopping.ts`). */
  readonly stopping: ReadonlySet<number>;
  /** The work bots are doing for one another (MIPI-157 PR 4), behind `workers`: each parent's, by bot. */
  readonly workers: readonly WorkerSummary[];
  /** The plans of the open chats, by conversation (MIPI-174), behind `plans`. */
  readonly plans: ReadonlyMap<number, PlanSummary>;
  /** Ends everything `parentId` has open on the bot, and tells the parent. Failures show on the error line. */
  stopWorker(parentId: number, conversationId: number): Promise<boolean>;
  /** Stop and Send now (MIPI-71), behind `run.control`. Failures show on the error line. */
  stopRun(conversationId: number): Promise<boolean>;
  sendNow(conversationId: number, submissionId: number): Promise<void>;
  clearError(message?: string): void;
  /** Loads the page of the transcript before the oldest entry loaded. */
  loadEarlier(conversationId: number): void;
  /** Loads the next page of entries missing in `gap`. */
  fillGap(conversationId: number, gap: TranscriptGap): void;
  /** Searches message text across the owner's conversations (MIPI-132), behind `history.search`. */
  searchHistory(query: string, includeArchived: boolean): Promise<HistorySearchOutcome>;
  /** Opens a conversation at one message: `jump` says when the transcript can scroll to it. */
  openEntry(conversationId: number, entryId: number): Promise<void>;
  /** The message a search hit is opening, until the transcript scrolled to it. */
  readonly jump: JumpTarget | undefined;
  clearJump(): void;
}

export function usePiSession(
  sessionId: string,
  initialConversationId?: number,
  host: { readonly platform: Platform; readonly connect: ConnectTransport } = {
    platform: webPlatform,
    connect: connectWebTransport,
  },
): PiSession {
  // One client per session id: the conversation to open first is read only when it is made.
  const client = useMemo(
    () =>
      new SessionClient({
        sessionId,
        ...(initialConversationId === undefined ? {} : { initialConversationId }),
        platform: host.platform,
        connect: host.connect,
      }),
    [sessionId],
  );
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);
  const {
    session,
    options,
    usage,
    usageLoading,
    usageError,
    diag,
    approvals,
    drafts,
    pictures,
    sending,
    stopping: pressed,
    workers,
    plans,
    jump,
  } = useSyncExternalStore(client.subscribe, client.getState, client.getState);
  const stopping = useMemo(
    () => stoppingConversations(pressed, session.activity, workers),
    [pressed, session.activity, workers],
  );

  return {
    status: session.status,
    capabilities: session.capabilities,
    conversations: session.conversations,
    marks: session.marks,
    activeConversationId: session.activeConversationId,
    activeConversation:
      session.activeConversationId === undefined
        ? undefined
        : session.snapshots[session.activeConversationId],
    activity: session.activity,
    holds: session.holds,
    error: session.error,
    options,
    usage,
    usageLoading,
    usageError,
    refreshUsage: client.refreshUsage,
    leaveUsage: client.leaveUsage,
    approvals,
    decideApproval: client.decideApproval,
    diag,
    subscribeDiag: client.subscribeDiag,
    unsubscribeDiag: client.unsubscribeDiag,
    configureConversation: client.configureConversation,
    updateSettings: client.updateSettings,
    updateDailyCaps: client.updateDailyCaps,
    saveProvider: client.saveProvider,
    deleteProvider: client.deleteProvider,
    saveModel: client.saveModel,
    deleteModel: client.deleteModel,
    openConversation: client.openConversation,
    createBot: client.createBot,
    createSideChat: client.createSideChat,
    renameBot: client.renameBot,
    archiveBot: client.archiveBot,
    restoreBot: client.restoreBot,
    setBotMark: client.setBotMark,
    forkConversation: client.forkConversation,
    setTyping: client.setTyping,
    drafts,
    pictures,
    sending,
    stopping,
    workers,
    plans,
    stopWorker: client.stopWorker,
    setDraft: client.setDraft,
    addToDraft: client.addToDraft,
    sendDraft: client.sendDraft,
    setPictures: client.setPictures,
    stopRun: client.stopRun,
    sendNow: client.sendNow,
    clearError: client.clearError,
    loadEarlier: client.loadEarlier,
    fillGap: client.fillGap,
    searchHistory: client.searchHistory,
    openEntry: client.openEntry,
    jump,
    clearJump: client.clearJump,
  };
}
