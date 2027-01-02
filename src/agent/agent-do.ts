import { knownZone, zoneName } from "../lib/when.ts";
import { admitChecked, imageBytes } from "./admission.ts";
import { fromBase64 } from "../lib/vault-key.ts";
import { MAX_IMAGE, raster } from "../lib/chat-images.ts";
import { projectedPage } from "./entry-pages.ts";
import { ChatImages, display, displayOps } from "./chat-images.ts";
import { fitLimits } from "./pi/images.ts";
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import {
  AgentDoc,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  configure,
  type Cursor,
  defineDocFamily,
  type ReportInfo,
  type EntryId,
  Harness,
  type TaskGraph,
  type WatchHandle,
} from "./pi/durable.ts";
import { openDurableObjectSqliteStorage } from "./pi/sqlite.ts";
import { ownerName } from "../lib/identity.ts";
import type { MutableModels } from "./pi/ai.ts";
import type { AgentComposition } from "./harness.ts";
import { composeMipi } from "./composition.ts";
import {
  boundConversation,
  Bots,
  clearBotFields,
  ConversationMeta,
  type ConversationMetaState,
  profileOf,
  setProfile,
  startingProfile,
  syncProfileTools,
} from "./conversations.ts";
import { ModelList } from "./model-list.ts";
import {
  type ConfigContext,
  deleteModel,
  deleteProvider,
  withChosenLists,
  EMPTY_PROVIDER_CONFIG,
  ProviderConfigDoc,
  refusedBaseUrl,
  refusedHeaders,
  saveModel,
  saveProvider,
  storedForm,
  storedProviderConfig,
} from "./provider-config.ts";
import {
  BUILTIN_PROVIDERS,
  builtinBindingKey,
  builtinCatalogIds,
  builtinHasBinding,
  isRetiredModel,
  builtinProviderChoices,
  builtinTarget,
  discoveredModelDefaults,
  discoverModels,
  discoverSavedModels,
  DiscoveryFailed,
  ProviderRuntime,
  type SeamDiscoveredModel,
  testProviderConnection,
} from "./pi/models.ts";
import { clampThinkingLevel } from "./pi/models.ts";
import { catalogFingerprint, replaceRetiredModels } from "./retired-models.ts";
import { compactionDefaults, compactionSettings, conversationCompaction } from "./pi/compaction.ts";
import type { ModelRef } from "./pi/shared.ts";
import {
  DEFAULT_PROFILE,
  isProfileName,
  MAIN_PROFILE,
  PICKABLE_PROFILES,
  profileOrDefault,
} from "./profiles.ts";
import { createBot, createSideChat, ensureBots, renameBot, switchToolGroups } from "./bots.ts";
import { bindBotDoor, BOT_LIST_CHANGE } from "./bot-tools.ts";
import {
  abortArchived,
  archivedIn,
  archivedRefusal,
  archiveBot,
  firstLineOf,
  replayHeld,
  restoreBot,
} from "./archive.ts";
import { nameFromFirstMessage, writeTitle } from "./titles.ts";
import {
  AGENT_SETTINGS_KIND,
  AgentSettings,
  configureModel,
  DEFAULT_THINKING_LEVEL,
  type AgentDefaults,
  renameOwner,
  withOwnHost,
  withOwnOrigin,
} from "./settings.ts";
import { ownerTimeZone, stampInput } from "./stamp.ts";
import { checkStoredData, CONVERSATION_KINDS_VERSION } from "./guard.ts";
import type {
  BotSecretPatch,
  PassphraseKdf,
  VaultChoice,
  VaultChoiceKind,
  NewBotSecret,
  SecretAuditQuery,
  VaultApprovalSubmission,
  VaultLoginResult,
  VaultLoginSubmission,
  VaultAudit,
  VaultItem,
  VaultList,
  VaultResult,
} from "../lib/vault.ts";
import { MAX_NAME } from "../lib/vault.ts";
import {
  cardRunOf,
  liveRunFirst,
  readVaultRows,
  resolveBotId,
  turnFacts,
  Vault,
  type VaultStatus,
} from "./vault.ts";
import {
  cardMethods,
  checkPolicy,
  defaultSiteLogin,
  LOGIN_INJECT,
  checkLoginReadPaths,
  loginSiteCheck,
  READ_METHODS,
  savedApproval,
} from "./vault-policy.ts";
import { EphemeralSweeper } from "./vault-ephemeral.ts";
import { parseDailyRunCap, setRunCap } from "./proactive.ts";
import {
  measureSpend,
  PAUSED_REPLY,
  parsePaused,
  parseSpendCap,
  setSpendCap,
  Spend,
  SPEND_DOC_KIND,
} from "./spend.ts";
import { bindLimitRecorder, PROVIDER_LIMIT_DOC_KIND } from "./limits.ts";
import { isPausedNow, refreshCapClock } from "./gates.ts";
import { AnswerSettlement } from "./answers.ts";
import { type LaneCaps, readHolds, readUsage, SessionHoldsTracker } from "./usage.ts";
import { ProviderUsageCache } from "./providers.ts";
import {
  type ExportCursor,
  type ExportHeader,
  type ExportPage,
  type ExportRow,
  exportHeader,
  exportPage,
  assertExportable,
  fingerprint,
  isStaleExport,
  isUnexportedTable,
  type Meta,
  readMeta,
  readSchema,
  restoreRows,
  restoreSchema,
  rowCounts,
  writeMeta,
} from "./maintenance.ts";
import {
  storedSchemaVersion,
  SUPPORTED_SCHEMA_VERSION,
  supportedTaskVersions,
} from "./pi/storage.ts";
import { MIPI_VERSION, PI_DURABLE_VERSION } from "../version.ts";
import {
  capabilityList,
  CORE_CAPABILITIES,
  InvalidClientCommand,
  InvalidAttachments,
  OversizedFrame,
  MAX_IMAGE_FRAME_CHARACTERS,
  parseClientCommand,
  type ClientCommand,
  type ConversationSummary,
  type DailyCapsChange,
  type DiagEvent,
  type DiagHealth,
  type DiagSnapshot,
  DEFAULT_DIAG_TAIL,
  type ModelOptions,
  type DiscoveredModel,
  PROVIDER_APIS,
  type ProviderApi,
  type ProviderConnectionStatus,
  type ProviderDiscoverRequest,
  type ProviderDiscoverResult,
  type ProviderConfig,
  type ProviderSetting,
  PROVIDER_SETTINGS_CHANGED,
  runCapProblem,
  sameProviderSettings,
  spendCapProblem,
  type ServerEvent,
  type SessionSnapshot,
  type UsageReadout,
  isDefaultPersonality,
  MAX_HISTORY_MATCHES,
} from "../protocol.ts";
import { HISTORY_SEARCH_SCAN_LIMIT, searchConversations } from "./history-search.ts";
import { listVisible, OWNER_ALL_SCOPE, OWNER_SCOPE } from "./visibility.ts";
import { KeyedSerialQueue } from "../lib/serial.ts";
import { RunControl } from "./run-control.ts";
import { readWork, WorkerWatch, workFrame, type WorkState } from "./worker-status.ts";
import { BrowserMeter } from "./browser-meter.ts";
import { BrowserControl, BrowserMeterSource } from "./browser-control.ts";
import { browserSettingsOf, BrowserSettingsDoc } from "./browser-settings.ts";
import { utcMonth } from "./browser-meter.ts";
import type { BrowserReply, BrowserStarted, BrowserView } from "../lib/browser.ts";
import type { TelegramInbound } from "../doors/telegram/update.ts";
import type { TelegramAdmission } from "../worker/telegram.ts";
import {
  AlarmScheduler,
  earliestWake,
  HEARTBEAT_MS,
  runAlarmConsumers,
  suspectLostAlarm,
} from "./alarm.ts";
import { type HeartbeatStatus, readHeartbeat } from "./heartbeat.ts";
import { WakeSources } from "./wake-sources.ts";
import {
  answerBrowserTakeover,
  answerFromWeb,
  approvalsIn,
  type BrowserTakeoverResult,
  ApprovalWatch,
  resolveApproval,
  wireApprovalSummary,
} from "./approvals.ts";
import { type DiagInput, DiagLog, type DiagQuery, errorText } from "./diag.ts";
import { errorReply, type ExtensionRouteInput, type ExtensionRouteReply } from "./routes.ts";
import {
  type GatewayAdminReply,
  type GatewayAdminRequest,
  gatewayOwnerTag,
  type GatewayRuntime,
  gatewaySocketTags,
  socketOwner,
  WEB_SOCKET_TAG,
} from "./gateways.ts";
import {
  ChatSessions,
  isSessionId,
  SESSION_HEADER,
  sessionOf,
  sessionTag,
  SIGNED_OUT,
} from "./chat-sessions.ts";
import { isTelegramChange, TelegramChannelRuntime } from "../doors/telegram/channel.ts";
import { readVapidConfig } from "../doors/web-push/crypto.ts";
import {
  type PushOutcome,
  type PushStatus,
  WEB_PUSH_CAPABILITY,
  WebPushRuntime,
} from "../doors/web-push/runtime.ts";
import type { SubscriptionView } from "../doors/web-push/subscriptions.ts";
import { botApiSender } from "../doors/telegram/bot-api.ts";
import { RelayRuntime, type RelayResult } from "../doors/relay/relay.ts";
import { webRequest } from "../doors/web/index.ts";
import { readBotMarks, setBotMark, WEB_DOOR_CAPABILITIES } from "../doors/web/marks.ts";
import { providerTestResult, type ProviderTestOutcome } from "./providers.ts";

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

const reportError = (
  message: string,
  error: unknown,
  details: Readonly<Record<string, unknown>> = {},
): void => {
  console.error(
    JSON.stringify({
      message,
      ...details,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
};

type ReportTask = Extract<ReportInfo, { kind: "task_error" }>["task"];

/** A harness report as a diagnostic event: its kind, task and extension, and the error's message. */
const harnessReportEvent = (report: ReportInfo, error: unknown): DiagInput => {
  const event = (
    level: "warn" | "error",
    about: {
      readonly task?: ReportTask;
      readonly extension?: string;
      readonly detail?: Readonly<Record<string, string | number>>;
    } = {},
  ): DiagInput => ({
    level,
    source: "harness",
    kind: "harness.report",
    outcome: "fault",
    summary: `${report.kind}: ${errorText(error)}`,
    ...(about.task === undefined
      ? {}
      : { taskId: String(about.task.id), convId: about.task.conversationId }),
    detail: {
      report: report.kind,
      ...(about.task === undefined ? {} : { task: about.task.kind }),
      ...(about.extension === undefined ? {} : { extension: about.extension }),
      ...about.detail,
    },
  });
  switch (report.kind) {
    case "storage_failed":
    case "listener_error":
      return event(report.kind === "storage_failed" ? "error" : "warn");
    case "migration_failed":
      return event("error", report);
    case "task_faulted":
    case "task_outdated":
      return event("error", { ...report, detail: { reason: report.reason } });
    case "task_interrupted":
      return event("error", {
        ...report,
        detail: { reason: report.reason, restarts: report.restarts },
      });
    case "task_error":
      return event("warn", report);
    case "extension_error":
      return event("error", report);
    case "host_error":
      return event("error", { ...report, detail: { callback: report.callback } });
    default: {
      const _: never = report;
      return event("error");
    }
  }
};

const CONVERSATION_PAGE_SIZE = 100;

type ConversationCommandReceipt =
  | {
      // Stored by builds before bots, which had `conversation.create`: kept so their receipts still read.
      command: "conversation.create";
      conversationId: ConversationId;
    }
  | {
      command: "bot.create";
      conversationId: ConversationId;
      name: string;
    }
  | {
      // A receipt an older build wrote for a side chat under a bot (COD-200): read only, never written since MIPI-136.
      command: "cobot.create";
      conversationId: ConversationId;
      bot: ConversationId;
      name: string;
    }
  | {
      command: "chat.create";
      conversationId: ConversationId;
      name: string;
    }
  | {
      command: "conversation.fork";
      conversationId: ConversationId;
      parentConversationId: ConversationId;
      entryId: EntryId;
    };

const ConversationCommandReceipts = defineDocFamily<
  {
    receipt?: ConversationCommandReceipt;
  },
  null
>({
  family: true,
  kind: "app.conversation-command-receipt",
  version: 1,
  scope: "session",
  initial: () => ({}),
  // Written once per request ID, so there is no delta history to bound.
  checkpointWhen: () => false,
});

const PUSH_UNAVAILABLE = { ok: false, status: 503, reason: "Unavailable" } as const;

type SessionConnectionState = {
  readonly username: string;
  readonly conversationId?: number;
  readonly typing?: true;
  /**
   * The conversation was archived when this socket opened it (COD-201): a read-only view, which archive changes never
   * move to MiPi. Cleared when it is restored. Kept in the attachment, so it survives hibernation.
   */
  readonly readOnly?: true;
  /** The socket takes the diagnostic live tail (`diag.subscribe`, COD-235). Kept across hibernation. */
  readonly diag?: true;
  /**
   * The page is hidden (`presence.visible`, MIPI-134): a backgrounded tab doesn't count as the owner watching, so
   * notices and Web Push alerts go out. Absent (an older client, or a visible page) counts as watching.
   */
  readonly visible?: false;
  /**
   * The agent is done with this socket (MDIST-8): its session ended, or sign-in couldn't confirm it. It gets nothing and
   * is listened to no more, also if the close never reached the client, and after hibernation.
   */
  readonly ended?: true;
};

type LegacyPartyServerAttachment = {
  readonly __user?: unknown;
};

type WSMessage = string | ArrayBuffer;

const isSessionConnectionState = (value: unknown): value is SessionConnectionState => {
  if (typeof value !== "object" || value === null || !("username" in value)) return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.username === "string" &&
    (state.conversationId === undefined ||
      (typeof state.conversationId === "number" &&
        Number.isSafeInteger(state.conversationId) &&
        state.conversationId > 0)) &&
    (state.typing === undefined || state.typing === true) &&
    (state.readOnly === undefined || state.readOnly === true) &&
    (state.diag === undefined || state.diag === true) &&
    (state.visible === undefined || state.visible === false) &&
    (state.ended === undefined || state.ended === true)
  );
};

const connectionState = (socket: WebSocket): SessionConnectionState | null => {
  const attachment: unknown = socket.deserializeAttachment();
  // Hibernated sockets can survive a deployment from the former PartyServer implementation.
  if (isSessionConnectionState(attachment)) return attachment;
  if (typeof attachment !== "object" || attachment === null || !("__user" in attachment)) {
    return null;
  }
  const legacy = attachment as LegacyPartyServerAttachment;
  return isSessionConnectionState(legacy.__user) ? legacy.__user : null;
};

const setConnectionState = (socket: WebSocket, state: SessionConnectionState): void => {
  // `ended` is for good: work that was under way when it was set must not write it away.
  const ended = connectionState(socket)?.ended === true;
  socket.serializeAttachment(ended ? { ...state, ended } : state);
};

/** Whether the agent still talks to this socket. */
const isOpenSocket = (socket: WebSocket): boolean =>
  socket.readyState === WebSocket.READY_STATE_OPEN && connectionState(socket)?.ended !== true;

const isReservedCloseCode = (code: number): boolean =>
  code === 1005 || code === 1006 || code === 1015;

const reciprocateClose = (socket: WebSocket, code: number, reason: string): void => {
  if (isReservedCloseCode(code)) return;
  try {
    socket.close(code, reason);
  } catch {
    // The socket is already closed or the peer is no longer reachable.
  }
};

const conversationSummary = (
  conversation: ConversationRecord,
  meta?: Readonly<ConversationMetaState> & { readonly profile?: string },
  latestEntryId?: number,
): ConversationSummary => ({
  id: conversation.id,
  ...(meta?.title === undefined ? {} : { title: meta.title }),
  ...(meta?.profile === undefined ? {} : { profile: meta.profile }),
  ...(meta?.kind === undefined ? {} : { kind: meta.kind }),
  ...(meta?.name === undefined ? {} : { name: meta.name }),
  ...(meta?.purpose === undefined ? {} : { purpose: meta.purpose }),
  // A plain copy: the meta is a document read, which can't be read once its commit settles.
  ...(meta?.personality === undefined
    ? {}
    : {
        personality: {
          preset: meta.personality.preset,
          ...(meta.personality.note === undefined ? {} : { note: meta.personality.note }),
        },
      }),
  ...(meta?.toolGroups === undefined ||
  meta.toolGroups.length === 0 ||
  (meta.kind !== "main" && meta.kind !== "bot")
    ? {}
    : { toolGroups: [...meta.toolGroups] }),
  ...(meta?.bot === undefined ? {} : { bot: meta.bot }),
  ...(meta?.archivedAt === undefined ? {} : { archivedAt: meta.archivedAt }),
  ...(latestEntryId === undefined ? {} : { latestEntryId }),
  ...(conversation.parent === undefined
    ? {}
    : {
        parent: {
          conversationId: conversation.parent.conversationId,
          at: conversation.parent.at,
        },
      }),
  ...(conversation.owner === undefined
    ? {}
    : { owner: { conversationId: conversation.owner.conversationId } }),
});

/**
 * What the agent is doing. Only `open` has a harness; every other state keeps doors and alarms paused.
 * - `refused`: the startup guard found data from a newer build (or a restore in progress) and didn't open it.
 * - `maintenance`: an export or restore is running; the harness is closed so nothing else writes.
 */
export type AgentState =
  | { readonly kind: "open" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "maintenance"; readonly mode: "export" | "restore" };

export interface AdminStatus {
  readonly state: AgentState;
  readonly meta: Meta;
  readonly build: {
    readonly mipi: string;
    readonly piDurable: string;
    readonly supportedSchema: number;
  };
  readonly bookmark?: string;
  readonly rows: Readonly<Record<string, number>>;
  /** The usage readout (M9) as last measured, with providers' cached figures, while open; absent if it failed. */
  readonly usage?: UsageReadout;
  readonly heartbeat?: HeartbeatStatus;
  /**
   * The vault (COD-255): whether bot secrets can be used, the stored key's fingerprint, and row counts. Never a key, a
   * value or a name. The deploy reads it before it deploys a lane's key.
   */
  readonly vault: VaultStatus;
  /**
   * The browser's container hours this UTC month (MIPI-118 PR 3b) as billed: runs still going or not yet pulled aren't
   * in it, since reading them would ask the backend. Absent until the agent opened.
   */
  readonly browser?: {
    readonly backend: string;
    readonly month: string;
    readonly billedSeconds: number;
    readonly limitHours: number;
  };
  /** The extensions in use, in default order, and any replaced at startup (COD-209); absent until composed. */
  readonly extensions?: {
    readonly active: readonly string[];
    readonly replaced: readonly {
      readonly replaced: string;
      readonly by: string;
      readonly tool: string;
    }[];
  };
}

/** A discovered model on the wire: an API pi-ai names that MiPi's settings don't is left off (MIPI-93). */
function discoveredChoice({ api, ...model }: SeamDiscoveredModel): DiscoveredModel {
  const known = (PROVIDER_APIS as readonly string[]).includes(api ?? "");
  return known ? { ...model, api: api as ProviderApi } : model;
}

export class MipiAgent extends DurableObject<Env> {
  #harness!: Harness;
  #models!: MutableModels;
  readonly #images = new ChatImages();
  /** The agent as composed at the last start: core, the built-in extensions, the profile table. */
  #composition: AgentComposition | undefined;
  #modelList!: ModelList;
  #modelDefaults: Readonly<AgentDefaults> = {};
  get #ownerProfile() {
    return {
      ownerName: ownerName(this.#modelDefaults.ownerName ?? this.env.MIPI_OWNER),
      timeZone: ownerTimeZone(this.#modelDefaults.timeZone),
    };
  }
  /** Applies the owner's provider settings to `#models` (COD-270). Made once per `#models`: it remembers the defaults. */
  #providers: ProviderRuntime | undefined;
  #providerConfig: ProviderConfig = EMPTY_PROVIDER_CONFIG;
  /** What MiPi last learned of each provider's connection (MIPI-93), in memory only: a restart starts unchecked. */
  readonly #providerStatus = new Map<string, ProviderConnectionStatus>();
  /** Stop and steer (MIPI-71), set while the harness is open. */
  #runControl: RunControl | undefined;
  /** What bots are doing for one another, for the web's strip (MIPI-157 PR 4). */
  #workers: WorkerWatch | undefined;
  /** The container-hours meter (MIPI-118 PR 3b), on this object's storage; its tables are made when the agent opens. */
  readonly #browserMeter = new BrowserMeter(this.ctx.storage.sql);
  /** Settings → Browser and the meter's wake, once the harness is open. */
  #browser: BrowserControl | undefined;
  readonly #settingsUpdates = new KeyedSerialQueue<"defaults">();
  #state: AgentState = { kind: "refused", reason: "Starting" };
  #pendingAlarmLost: number | undefined;
  /** The close in progress before maintenance (`#closeForMaintenance`). */
  #closing: Promise<void> | undefined;
  /** The data's fingerprint when the current export began; a different one at the end means something wrote. */
  #exportFingerprint: string | undefined;
  #activity!: WatchHandle<TaskGraph>;
  /** The pending approvals (COD-173), read off the task graph: made with each harness. */
  #approvals: ApprovalWatch | undefined;
  readonly #views = new Map<WebSocket, WatchHandle<ConversationView>>();
  readonly #typingConnections = new Set<WebSocket>();
  /** Sockets about to be sent their first `workers.list`: a broadcast of it meanwhile leaves them out. */
  readonly #connecting = new Set<WebSocket>();
  /** The conversation a socket is being moved to, until its attachment says so: its plan counts as shown meanwhile. */
  readonly #opening = new WeakMap<WebSocket, ConversationId>();
  readonly #connectionOperations = new KeyedSerialQueue<WebSocket>();
  /**
   * The diagnostic log (COD-216, `diag.ts`): raw SQLite outside Pi Durable, so it records in every state. Nothing is
   * written while maintenance runs: an export's fingerprint includes the database size.
   */
  readonly #diag = new DiagLog(this.ctx.storage.sql, {
    canWrite: () => this.#state.kind !== "maintenance",
    // The live tail: only sockets that asked get a frame, so plain chat sends none.
    onEmit: (event) => this.#broadcastDiag(event),
  });
  /**
   * The parts that need the alarm besides Pi Durable (`wake-sources.ts`): registered while the harness opens
   * (`#initialize`), cleared when it closes (`#shutdown`).
   */
  readonly #wakeSources = new WakeSources(reportError, this.#diag);
  /** The one alarm, for Pi Durable's sleeps, the wake sources and the heartbeat (`alarm.ts`). */
  readonly #alarm = new AlarmScheduler(this.ctx.storage, () => this.#wakeSources.wake());
  /** The Telegram door's admissions, replies and outbox; present while the harness is open. */
  #telegram: TelegramChannelRuntime | undefined;
  #answers: AnswerSettlement | undefined;
  /** The Web Push door's runtime (MIPI-134), while the harness is open. */
  #webPush: WebPushRuntime | undefined;
  /** What holds the open sockets were last sent: a spend or limit commit broadcasts only on a change. */
  readonly #sentHolds = new SessionHoldsTracker();
  /** The PiDu relay's admissions and results (M7); present while the harness is open. */
  #relay: RelayRuntime | undefined;
  /** Each provider's own usage figures for the readout (M9), cached in memory only. */
  #providerUsage = new ProviderUsageCache([]);
  /** Chats whose session isn't confirmed yet since they opened: they get nothing, whatever another chat's answer was. */
  readonly #unconfirmed = new WeakSet<WebSocket>();
  /** The sign-in sessions of the open chats (MDIST-8). */
  readonly #sessions = new ChatSessions(
    (session) => this.sessionLive(session),
    (session, verdict) => this.#endChats(session, verdict),
  );
  /** The active extensions' gateways (MIPI-153), by extension, while the agent is open. */
  #gateways: ReadonlyMap<string, GatewayRuntime> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.#start({ checkAlarm: true }));
  }

  /** Opens the agent unless maintenance is running or the startup guard refuses the stored data. */
  async #start({ checkAlarm = false }: { readonly checkAlarm?: boolean } = {}): Promise<void> {
    const sql = this.ctx.storage.sql;
    let meta = readMeta(sql);
    const staleExport = isStaleExport(meta);
    // Read before the flag is cleared below; reported once the agent is out of maintenance.
    const staleStartedAt = staleExport ? Number(meta.maintenance_started_at) : undefined;
    if (staleExport) {
      // The script that began this export died; nothing is half-written by an export, so the agent opens again.
      reportError("Abandoned a stale export", new Error("The export never ended"), {
        startedAt: meta.maintenance_started_at,
      });
      writeMeta(sql, { maintenance: undefined, maintenance_started_at: undefined });
      meta = readMeta(sql);
    }
    if (meta.maintenance === "export" || meta.maintenance === "restore") {
      this.#state = { kind: "maintenance", mode: meta.maintenance };
      reportError("Started during maintenance", new Error(`A ${meta.maintenance} was running`), {
        build: MIPI_VERSION,
      });
      // Not stored while maintenance runs: it goes to the console in the event's shape.
      this.#diag.emit({
        level: "warn",
        source: "do",
        kind: "startup.maintenance",
        outcome: "held",
        summary: `Started during a ${meta.maintenance}; the agent stays closed until it ends`,
        detail: { mode: meta.maintenance, build: MIPI_VERSION },
      });
      return;
    }
    // Out of maintenance from here (after `exportEnd`, `restoreEnd`, a stale export): what opening reports is stored.
    this.#state = { kind: "refused", reason: "Starting" };
    if (staleStartedAt !== undefined) {
      this.#diag.emit({
        level: "warn",
        source: "do",
        kind: "maintenance.stale_export",
        outcome: "fault",
        summary: "Abandoned an export whose script never ended it",
        ...(Number.isFinite(staleStartedAt) ? { detail: { startedAt: staleStartedAt } } : {}),
      });
    }
    // A composition from an earlier start must not show beside a refusal of this one.
    this.#composition = undefined;
    let composition: AgentComposition;
    try {
      composition = this.#compose();
    } catch (error) {
      // Two extensions claiming one name or tool: a wiring mistake in this build. Refuse clearly, never half-run.
      const reason = `The extensions don't compose: ${error instanceof Error ? error.message : String(error)}`;
      this.#state = { kind: "refused", reason };
      reportError("Composing the agent failed", error, { build: MIPI_VERSION });
      this.#diag.emit({
        level: "error",
        source: "do",
        kind: "startup.refused",
        outcome: "refused",
        summary: reason,
        detail: { cause: "composition", build: MIPI_VERSION },
      });
      await this.ctx.storage.deleteAlarm();
      return;
    }
    this.#composition = composition;
    const guard = checkStoredData(sql, composition.tasks);
    if (!guard.ok) {
      this.#state = { kind: "refused", reason: guard.reason };
      reportError("Startup guard refused the stored data", new Error(guard.reason), {
        storedBy: guard.storedBy,
        build: MIPI_VERSION,
      });
      this.#diag.emit({
        level: "error",
        source: "do",
        kind: "startup.refused",
        outcome: "refused",
        summary: guard.reason,
        detail: {
          cause: "startup-guard",
          build: MIPI_VERSION,
          ...(guard.storedBy === undefined ? {} : { storedBy: guard.storedBy }),
        },
      });
      // Nothing can run, so no heartbeat: a newer deploy or a restore reopens the object.
      await this.ctx.storage.deleteAlarm();
      return;
    }
    // The vault opens with the lane's keys before anything can use it. A missing or wrong key locks the vault alone.
    await composition.vault?.open({
      current: this.env.MIPI_VAULT_KEY,
      previous: this.env.MIPI_VAULT_KEY_PREVIOUS,
    });
    this.#browserMeter.ensureTables();
    const opening = Date.now();
    await this.#initialize(checkAlarm && !staleExport && meta.app_version !== undefined);
    // Recorded only after Pi Durable opened the data successfully.
    writeMeta(sql, {
      app_version: MIPI_VERSION,
      pi_durable_version: PI_DURABLE_VERSION,
      schema_version: String(storedSchemaVersion(sql) ?? SUPPORTED_SCHEMA_VERSION),
      task_versions: JSON.stringify(supportedTaskVersions(composition.tasks)),
      // The side chats are split from the cobots by now (`ensureBots`, MIPI-136): a build that can't tell them apart
      // refuses this data (`checkStoredData`).
      conversation_kinds: String(CONVERSATION_KINDS_VERSION),
    });
    this.#state = { kind: "open" };
    this.#openGateways(composition);
    this.#diag.emit({
      level: "info",
      source: "do",
      kind: "startup.open",
      outcome: "ok",
      summary: `Opened MiPi ${MIPI_VERSION}`,
      durationMs: Date.now() - opening,
      detail: {
        build: MIPI_VERSION,
        piDurable: PI_DURABLE_VERSION,
        ...(meta.app_version === undefined || meta.app_version === MIPI_VERSION
          ? {}
          : { previous: meta.app_version }),
      },
    });
  }

  /**
   * Closes the agent before maintenance takes the object, outside `blockConcurrencyWhile`. `harness.close()` waits for
   * the work in flight (a reminder that came due as the agent opened, a door's commit), and that work can wait on
   * events the object's input gate holds back while `blockConcurrencyWhile` runs: closed inside it, the two waited on
   * each other until the object was reset, and an export beginning on a cold start (a deploy's backup) never began.
   * The agent stops taking work first (`#shutdown` leaves `open` before it awaits anything), so nothing new starts.
   */
  async #closeForMaintenance(): Promise<void> {
    // Two maintenance calls at once share one close: the second must not take the object while the first still closes.
    this.#closing ??= this.#shutdown().finally(() => {
      this.#closing = undefined;
    });
    await this.#closing;
  }

  /** Closes the harness and every connection, so nothing writes while maintenance runs. */
  async #shutdown(): Promise<void> {
    if (this.#state.kind !== "open") return;
    this.#flushPendingAlarmLost();
    this.#state = { kind: "refused", reason: "Closing" };
    for (const socket of this.#connections()) {
      try {
        socket.close(1012, "Maintenance");
      } catch {
        // Already closing.
      }
      await this.#stopView(socket);
    }
    this.#typingConnections.clear();
    // Every socket is closed: the next open starts from what its first socket is sent.
    this.#sentHolds.reset();
    // Closes the Telegram door and the memory pass, and empties the list for the next open.
    this.#wakeSources.close();
    this.#telegram = undefined;
    this.#answers = undefined;
    this.#webPush = undefined;
    this.#relay?.close();
    this.#relay = undefined;
    this.#runControl = undefined;
    this.#workers = undefined;
    this.#browser = undefined;
    // Calls in flight end with a clear error, and the gateways close their sockets: a peer reconnects once reopened.
    for (const [owner, runtime] of this.#gateways ?? []) {
      try {
        runtime.close();
      } catch (error) {
        reportError("Closing a gateway failed", error, { owner });
      }
    }
    this.#gateways = undefined;
    await this.#activity.stop();
    // No frame comes after the stop; the notices already queued finish before the harness closes.
    await this.#approvals?.settled();
    this.#approvals = undefined;
    await this.#harness.close(BACKGROUND_CONTEXT);
    await this.#alarm.settled();
  }

  #refusal(): Response {
    const state = this.#state;
    return json(
      state.kind === "refused"
        ? { error: "Unavailable", reason: state.reason }
        : {
            error: "Maintenance in progress",
            mode: state.kind === "maintenance" ? state.mode : undefined,
          },
      503,
      { "Retry-After": "60" },
    );
  }

  // ---- Admin (called by the Worker's /api/admin routes, which check ADMIN_TOKEN) ----

  async adminStatus(): Promise<AdminStatus> {
    this.#flushPendingAlarmLost();
    let bookmark: string | undefined;
    try {
      bookmark = await this.ctx.storage.getCurrentBookmark();
    } catch {
      // Point-in-time recovery is not available here.
    }
    let usage: UsageReadout | undefined;
    let heartbeat: HeartbeatStatus | undefined;
    let browser: AdminStatus["browser"];
    if (this.#state.kind === "open") {
      const now = Date.now();
      try {
        heartbeat = await readHeartbeat(
          this.#harness,
          this.ctx.storage.sql,
          this.#composition!.extensions.active.flatMap(({ schedules }) => schedules ?? []),
          now,
        );
      } catch (error) {
        reportError("Reading the heartbeat for the admin status failed", error);
      }
      try {
        // As stored: no provider is asked and nothing is written, so a deploy's checks never wait or write.
        usage = await readUsage(this.#harness, this.#providerUsage, now, {
          fresh: false,
          laneCaps: this.#laneCaps(),
          isUnpriced: this.#isUnpriced,
        });
      } catch (error) {
        reportError("Reading the usage for the admin status failed", error);
      }
      try {
        // As billed: no backend is asked, so a deploy's checks never wake a container.
        const settings = browserSettingsOf(
          await this.#harness.snapshot(BrowserSettingsDoc, BACKGROUND_CONTEXT),
        );
        const month = utcMonth(now);
        browser = {
          backend: settings.backend,
          month,
          billedSeconds: this.#browserMeter.billed(month),
          limitHours: settings.hoursPerMonth,
        };
      } catch (error) {
        reportError("Reading the browser meter for the admin status failed", error);
      }
    }
    return {
      state: this.#state,
      meta: readMeta(this.ctx.storage.sql),
      build: {
        mipi: MIPI_VERSION,
        piDurable: PI_DURABLE_VERSION,
        supportedSchema: SUPPORTED_SCHEMA_VERSION,
      },
      ...(bookmark === undefined ? {} : { bookmark }),
      rows: rowCounts(this.ctx.storage.sql),
      vault: this.#vaultStatus(),
      ...(usage === undefined ? {} : { usage }),
      ...(heartbeat === undefined ? {} : { heartbeat }),
      ...(browser === undefined ? {} : { browser }),
      ...(this.#composition === undefined
        ? {}
        : {
            extensions: {
              active: this.#composition.extensions.active.map(({ name }) => name),
              replaced: this.#composition.extensions.replacements,
            },
          }),
    };
  }

  async #withVault<T>(work: (vault: Vault) => Promise<VaultResult<T>>): Promise<VaultResult<T>> {
    await this.#reopenIfStaleExport();
    return this.#exclusive(async () => {
      const vault = this.#composition?.vault;
      if (this.#state.kind !== "open" || !(vault instanceof Vault)) {
        return { ok: false, kind: "unavailable", reason: "The agent's vault is unavailable" };
      }
      return work(vault);
    });
  }

  #knownProvider(id: string): boolean {
    return (
      builtinProviderChoices().some((provider) => provider.id === id) ||
      this.#providerConfig.providers.some((provider) => provider.id === id)
    );
  }

  async vaultSaveProviderKey(
    id: string,
    value: string,
    expectedBaseUrl?: string | null,
    expectedProvider?: ProviderSetting | null,
  ): Promise<VaultResult<null>> {
    const saved = await this.#withVault<null>(async (vault) => {
      if (!this.#knownProvider(id))
        return { ok: false, kind: "missing", reason: "No such provider" };
      const current = this.#providerConfig.providers.find((provider) => provider.id === id) ?? null;
      if (expectedProvider !== undefined && !sameProviderSettings(current, expectedProvider))
        return { ok: false, kind: "invalid", reason: PROVIDER_SETTINGS_CHANGED };
      const currentUrl = current?.baseUrl ?? null;
      if (expectedBaseUrl !== undefined && expectedBaseUrl !== currentUrl)
        return {
          ok: false,
          kind: "invalid",
          reason: "Provider endpoint changed. Reopen the editor.",
        };
      const result = await vault.saveProviderKey(id, value);
      if (result.ok) this.#forgetProviderReads(id);
      return result;
    });
    if (saved.ok) await this.#publishProviderOptions();
    return saved;
  }

  async vaultDeleteProviderKey(id: string): Promise<VaultResult<null>> {
    const deleted = await this.#withVault(async (vault) => {
      const result = vault.removeProviderKey(id);
      if (result.ok) this.#forgetProviderReads(id);
      return result;
    });
    if (deleted.ok) await this.#publishProviderOptions();
    return deleted;
  }

  async #publishProviderOptions(): Promise<void> {
    if (this.#connections().length === 0) return;
    // The mutation is already committed. A failed picker refresh should not fail its HTTP response.
    try {
      const options = await this.#options();
      this.#broadcast({ type: "options.updated", options });
    } catch {
      reportError("Couldn't refresh provider options", new Error("Options refresh failed"));
    }
  }

  async vaultTestProvider(id: string): Promise<VaultResult<{ status: number }>> {
    await this.#reopenIfStaleExport();
    if (this.#state.kind !== "open") {
      return { ok: false, kind: "unavailable", reason: "The agent is unavailable" };
    }
    if (this.#models.getProvider(id) === undefined) {
      return { ok: false, kind: "missing", reason: "The provider is missing or disabled" };
    }
    const custom = this.#providerConfig.providers.find(
      (setting) => setting.kind === "custom" && setting.id === id,
    );
    let outcome: ProviderTestOutcome;
    try {
      outcome = {
        kind: "answered",
        status: await testProviderConnection(
          this.#models,
          id,
          custom?.kind === "custom" ? custom : undefined,
        ),
      };
    } catch (error) {
      outcome = { kind: "threw", error };
    }
    const reply = providerTestResult(outcome);
    this.#recordConnection(id, reply);
    await this.#publishProviderOptions();
    return reply;
  }

  /**
   * A provider's live models (MIPI-93): a saved one's, read with its own key (and recorded as its connection status),
   * or a draft's from the add or edit form, read with the key typed there. A draft's endpoint and headers get the
   * same checks a save does, its key is used for this request only, and every failure is in MiPi's own words.
   */
  /**
   * A typed model ID's facts (MIPI-137): from the provider's own catalog, another shipped catalog, or the fallback
   * limits. It reads only the shipped catalogs: no network, no writes, no provider key. A borrowed match has no API.
   */
  async vaultLookupModel(ref: ModelRef): Promise<VaultResult<Omit<SeamDiscoveredModel, "api">>> {
    const { api: _api, ...defaults } = discoveredModelDefaults(ref.modelId, ref.provider);
    return { ok: true, data: defaults };
  }

  async vaultDiscoverProviders(
    request: ProviderDiscoverRequest,
  ): Promise<VaultResult<ProviderDiscoverResult>> {
    await this.#reopenIfStaleExport();
    if (this.#state.kind !== "open") {
      return { ok: false, kind: "unavailable", reason: "The agent is unavailable" };
    }
    const ownHosts =
      (await this.#harness.snapshot(AgentSettings, BACKGROUND_CONTEXT))?.ownHosts ?? [];
    let found: () => Promise<readonly SeamDiscoveredModel[]>;
    switch (request.kind) {
      case "saved": {
        const id = request.provider;
        if (this.#models.getProvider(id) === undefined)
          return { ok: false, kind: "missing", reason: "The provider is missing or disabled" };
        const custom = this.#providerConfig.providers.find(
          (setting) => setting.kind === "custom" && setting.id === id,
        );
        found = () =>
          discoverSavedModels(this.#models, id, custom?.kind === "custom" ? custom : undefined);
        break;
      }
      case "builtin": {
        if (BUILTIN_PROVIDERS[request.provider] === undefined)
          return { ok: false, kind: "invalid", reason: "Not one of pi-ai's providers" };
        if (request.baseUrl !== undefined) {
          const refused = refusedBaseUrl(request.baseUrl, ownHosts);
          if (refused !== undefined) return { ok: false, kind: "invalid", reason: refused };
        }
        const target = builtinTarget(request.provider, request.baseUrl);
        if (target === undefined)
          return {
            ok: false,
            kind: "unavailable",
            reason: "The provider has no model-list endpoint",
          };
        // No key typed and the shipped endpoint: the lane's env key for that vendor answers, as it would once added
        // (MIPI-94's "Env key active"). A moved endpoint never gets it.
        const apiKey =
          request.apiKey ??
          (request.baseUrl === undefined
            ? await builtinBindingKey(request.provider, (name) => this.#setting(name))
            : undefined);
        found = () =>
          discoverModels({
            provider: request.provider,
            ...target,
            ...(apiKey === undefined ? {} : { apiKey }),
          });
        break;
      }
      case "custom": {
        const refused =
          refusedBaseUrl(request.baseUrl, ownHosts) ?? refusedHeaders(request.headers);
        if (refused !== undefined) return { ok: false, kind: "invalid", reason: refused };
        found = () =>
          discoverModels({
            provider: "custom",
            baseUrl: request.baseUrl,
            api: request.api,
            ...(request.headers === undefined ? {} : { headers: request.headers }),
            ...(request.apiKey === undefined ? {} : { apiKey: request.apiKey }),
          });
        break;
      }
      default: {
        const _: never = request;
        return _;
      }
    }
    let reply: VaultResult<ProviderDiscoverResult>;
    try {
      const models = await found();
      reply = {
        ok: true,
        data: { status: "ok", checkedAt: Date.now(), models: models.map(discoveredChoice) },
      };
    } catch (error) {
      // A built-in with no credential can't be checked (`invalid`), so it isn't recorded as a failed connection.
      reply =
        error instanceof DiscoveryFailed
          ? { ok: false, kind: error.kind, reason: error.message }
          : { ok: false, kind: "unavailable", reason: "Could not reach the provider" };
    }
    if (request.kind === "saved") {
      this.#recordConnection(request.provider, reply);
      await this.#publishProviderOptions();
    }
    return reply;
  }

  /** A test or discovery's answer as the provider's connection status (MIPI-93). A missing key isn't a check. */
  #recordConnection(id: string, reply: VaultResult<unknown>): void {
    if (reply.ok) this.#noteConnection(id, undefined);
    else if (reply.kind === "unavailable") this.#noteConnection(id, reply.reason);
  }

  /**
   * Records a check's outcome: connected, or an error with MiPi's reason. `checkedAt` is when the status last changed,
   * so a repeat of the same outcome leaves it (and every options frame built meanwhile) as it was.
   */
  #noteConnection(id: string, failure: string | undefined): void {
    const prior = this.#providerStatus.get(id);
    const same =
      failure === undefined
        ? prior?.state === "connected"
        : prior?.state === "error" && prior.reason === failure;
    if (same) return;
    this.#providerStatus.set(
      id,
      failure === undefined
        ? { state: "connected", checkedAt: Date.now() }
        : { state: "error", reason: failure, checkedAt: Date.now() },
    );
  }

  /**
   * The vault outside the exclusive section, for work that only calls out (MIPI-112 review), as `vaultTestProvider`
   * and `vaultDiscoverProviders` do: a provider's HTTP calls never hold the object's input gate.
   */
  async #vaultForCallOut(): Promise<VaultResult<Vault>> {
    await this.#reopenIfStaleExport();
    const vault = this.#composition?.vault;
    if (this.#state.kind !== "open" || !(vault instanceof Vault)) {
      return { ok: false, kind: "unavailable", reason: "The agent's vault is unavailable" };
    }
    return { ok: true, data: vault };
  }

  /** Step one of connecting a vault provider from the web Vault (MIPI-112): how to derive the key in the browser. */
  async vaultBeginProviderSetup(
    id: string,
    fields: Readonly<Record<string, string>>,
  ): Promise<VaultResult<{ readonly kdf: PassphraseKdf }>> {
    const vault = await this.#vaultForCallOut();
    if (!vault.ok) return vault;
    return vault.data.beginProviderSetup(id, fields);
  }

  /**
   * Step two: the browser's derived key (32 bytes) and the fields. The provider checks them outside the exclusive
   * section; only storing the credential, encrypted, takes it.
   */
  async vaultFinishProviderSetup(
    id: string,
    fields: Readonly<Record<string, string>>,
    derivedKey: Uint8Array<ArrayBuffer>,
  ): Promise<VaultResult<null>> {
    const vault = await this.#vaultForCallOut();
    if (!vault.ok) {
      derivedKey.fill(0);
      return vault;
    }
    const connected = await vault.data.connectProvider(id, fields, derivedKey);
    if (!connected.ok) return connected;
    return this.#withVault((current) =>
      current.storeProviderCredential(id, connected.data.credential),
    );
  }

  /** Turns a vault provider with a setup on or off (MIPI-114, Settings → Vault). */
  vaultSetProviderEnabled(id: string, enabled: boolean): Promise<VaultResult<null>> {
    return this.#withVault(async (vault) => vault.setProviderEnabled(id, enabled));
  }

  /** The entries a connected vault provider offers to pick from (MIPI-114), read outside the exclusive section. */
  async vaultProviderChoices(
    id: string,
    kind: VaultChoiceKind,
  ): Promise<VaultResult<{ readonly choices: readonly VaultChoice[] }>> {
    const vault = await this.#vaultForCallOut();
    if (!vault.ok) return vault;
    return vault.data.providerChoices(id, kind);
  }

  /** Settings → Browser (MIPI-118 PR 3b), for `GET /api/browser`. */
  browserView(): Promise<BrowserReply<BrowserView>> {
    return this.#withBrowser((browser) => browser.view());
  }

  /** `PUT /api/browser/settings`: the Worker passes the parsed JSON, checked here. */
  browserUpdate(input: unknown): Promise<BrowserReply<BrowserView>> {
    return this.#withBrowser((browser) => browser.update(input));
  }

  /** `POST /api/browser/start`: the viewer's link (view-only) is in this answer only. */
  browserStart(): Promise<BrowserReply<BrowserStarted>> {
    return this.#withBrowser((browser) => browser.start());
  }

  browserClearProfile(): Promise<BrowserReply<BrowserView>> {
    return this.#withBrowser((browser) => browser.clearProfile());
  }

  browserStop(): Promise<BrowserReply<BrowserView>> {
    return this.#withBrowser((browser) => browser.stop());
  }

  /** `POST /api/browser/live-view`: the link of a browser already running; never starts one. */
  browserLiveView(): Promise<BrowserReply<{ readonly liveViewUrl: string }>> {
    return this.#withBrowser((browser) => browser.liveView());
  }

  /** `POST /api/browser/takeover` (PR 3c): the owner takes the browser; the link with input is in this answer only. */
  browserTakeOver(): Promise<BrowserReply<BrowserStarted>> {
    return this.#withBrowser((browser) => browser.takeOver());
  }

  /** `POST /api/browser/release`: Done or Cancel; the Worker passes the parsed JSON, checked here. */
  browserRelease(input: unknown): Promise<BrowserReply<BrowserStarted>> {
    return this.#withBrowser((browser) => browser.release(input));
  }

  /**
   * Done or Cancel on a `browser_ask_owner` card (PR 3c): answers it as the card's own buttons would, but only a card
   * that asks the owner into the browser. Undefined once delivered, or why not.
   */
  async #answerBrowserRequest(
    approvalId: string,
    decision: "approve" | "deny",
    note: string | undefined,
  ): Promise<BrowserTakeoverResult> {
    return this.#exclusive(async () => {
      const approvals = this.#approvals;
      if (approvals === undefined) return { kind: "ended", reason: "That request already ended." };
      return answerBrowserTakeover({
        approvals,
        harness: this.#harness,
        graph: () => this.#activity.value,
        archived: archivedRefusal,
        arm: () => this.#alarm.schedule({ ...this.#harness.wake(), active: true }),
        approvalId,
        decision,
        ...(note === undefined ? {} : { note }),
        now: Date.now(),
        context: BACKGROUND_CONTEXT,
      });
    });
  }

  /** The backend whose view the Worker may serve now (`/api/browser/view/*`) and whether the owner has it. */
  async browserViewBackend(): Promise<
    { readonly id: string; readonly takenOver: boolean } | undefined
  > {
    await this.#reopenIfStaleExport();
    const browser = this.#browser;
    return this.#state.kind === "open" && browser !== undefined ? browser.viewBackend() : undefined;
  }

  /** Runs Settings → Browser's `work` once the agent is open; outside a `#exclusive` section, since a start waits. */
  async #withBrowser<T>(
    work: (browser: BrowserControl) => Promise<BrowserReply<T>>,
  ): Promise<BrowserReply<T>> {
    await this.#reopenIfStaleExport();
    const browser = this.#browser;
    if (this.#state.kind !== "open" || browser === undefined) {
      return {
        ok: false,
        status: 503,
        reason:
          this.#state.kind === "maintenance"
            ? "Maintenance in progress"
            : "The agent is unavailable",
      };
    }
    return work(browser);
  }

  /** Forgets a connected vault provider's credential. */
  vaultDisconnectProvider(id: string): Promise<VaultResult<null>> {
    return this.#withVault(async (vault) => vault.disconnectProvider(id));
  }

  vaultListBotSecrets(): Promise<VaultResult<VaultList>> {
    return this.#withVault(async (vault) => {
      const lastUsed = vault.lastUsedBySecret();
      const items = vault.listBotSecrets().map((item) => {
        const lastUsedAt = lastUsed.get(item.id);
        return lastUsedAt === undefined ? item : { ...item, lastUsedAt };
      });
      return {
        ok: true,
        data: { status: vault.lock, providers: vault.installedProviders(), items },
      };
    });
  }

  vaultCreateBotSecret(input: NewBotSecret): Promise<VaultResult<VaultItem>> {
    return this.#withVault(async (vault) => {
      const result = await vault.saveBotSecret(input);
      if (!result.ok) return result;
      const item = vault.botSecret(result.id);
      if (item === undefined)
        return { ok: false, kind: "unavailable", reason: "The saved metadata couldn't be read" };
      return { ok: true, data: { item } };
    });
  }

  /**
   * The owner's answer on a login card (MIPI-117), from `POST /api/vault/approvals/:id` only. The site is the one the
   * card asked for, checked again here. "Save to vault" adds a new Login (a name another login for the site has is
   * refused, never overwritten); otherwise the login is kept encrypted for the asking run only. Either way the card
   * is the owner's first-use approval of the site for that run, and the approval's signal carries only the id.
   */
  vaultAnswerLoginRequest(
    id: string,
    { login }: VaultLoginSubmission,
  ): Promise<VaultResult<VaultLoginResult>> {
    return this.#withVault(async (vault) => {
      const approvals = this.#approvals;
      const ended = {
        ok: false,
        kind: "missing",
        reason: "That request was already answered or has ended.",
      } as const;
      const pending = approvals?.list.find((approval) => approval.id === id);
      const request = pending?.secretRequest;
      if (
        approvals === undefined ||
        pending === undefined ||
        request?.kind !== "login" ||
        (pending.expiresAt !== undefined && pending.expiresAt <= Date.now()) ||
        !approvalsIn(this.#activity.value).some((ref) => ref.id === id)
      )
        return ended;
      const archived = await this.#harness.commit(
        (tx) => archivedRefusal(tx, pending.conversationId),
        BACKGROUND_CONTEXT,
      );
      if (archived !== undefined) return { ...ended, reason: archived };
      // Fails closed: nothing is kept in the clear, ever.
      if (vault.lock.state === "locked")
        return { ok: false, kind: "locked", reason: vault.lock.reason };
      const { ownHosts, run } = await this.#harness.commit(
        async (tx) => ({
          ownHosts: [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
          run: await cardRunOf(tx, pending.conversationId),
        }),
        BACKGROUND_CONTEXT,
      );
      const site = loginSiteCheck(request.site, ownHosts);
      if (!site.ok) return { ok: false, kind: "invalid", reason: site.reason };
      const chosen = cardMethods(request.methods, login.methods);
      if (!chosen.ok) return { ok: false, kind: "invalid", reason: chosen.reason };
      const { methods } = chosen;
      // Signing in approves the first read only on a card with no warning (MIPI-117), as the card says.
      const coversSignIn = !request.notFromOwner;
      const coversFirstRead = !request.untrustedRun && coversSignIn;
      // The read paths the card showed (MIPI-119), checked again: for this task only, never on a saved login's policy.
      const paths = checkLoginReadPaths(request.readPaths);
      if (!paths.ok) return { ok: false, kind: "invalid", reason: paths.reason };
      const readPaths = paths.paths;
      if (run === undefined)
        return { ...ended, reason: "The task that asked for this login has ended." };
      // A site name can be longer than a name may be: the fallback is cut to fit, as the card cuts it.
      const name =
        (login.name ?? "").trim() || request.name?.trim() || site.host.slice(0, MAX_NAME);

      // Arm recovery first, as for any answer that wakes a call.
      await this.#alarm.schedule({ ...this.#harness.wake(), active: true });
      let made: VaultLoginResult;
      let undo: () => void;
      if (login.save) {
        const created = await vault.saveBotSecret({
          category: "site-login",
          name,
          value: login.password,
          policy: {
            botAccess: login.access ?? "first-use",
            bots: [request.botId],
            hosts: [site.host],
            methods,
            inject: LOGIN_INJECT,
            login: defaultSiteLogin(site.host, login.username),
          },
        });
        if (!created.ok) return created;
        // A card that warned the owner approves no read (MIPI-117): the first read asks like any other.
        vault.putCardGrant({
          coversSignIn,
          coversFirstRead,
          secretId: created.id,
          conversationId: pending.conversationId,
          botId: request.botId,
          host: site.host,
          run,
          readPaths,
        });
        made = { id: created.id, name, site: site.host, saved: true };
        undo = () => {
          vault.removeEphemeral(created.id);
          vault.removeBotSecret(created.id);
        };
      } else {
        const kept = await vault.putTemporaryLogin({
          conversationId: pending.conversationId,
          botId: request.botId,
          host: site.host,
          name,
          methods,
          username: login.username,
          password: login.password,
          run,
          coversFirstRead,
          coversSignIn,
          readPaths,
        });
        if (!kept.ok) return kept;
        made = { id: kept.id, name, site: site.host, saved: false, expiresAt: kept.expiresAt };
        undo = () => vault.removeEphemeral(kept.id);
      }
      let delivered = false;
      try {
        const at = Date.now();
        if (pending.expiresAt !== undefined && pending.expiresAt <= at) return ended;
        // Only the id: the password never enters the approval's signal, which Pi Durable stores in the clear.
        const result = await resolveApproval(
          this.#harness,
          this.#activity.value,
          id,
          { decision: "approve", secretId: made.id, decidedBy: "web" },
          at,
          BACKGROUND_CONTEXT,
        );
        if (result.kind !== "resolved") return ended;
        delivered = true;
        approvals.answered(id);
        // The temporary row's expiry is a wake: an idle object wakes to purge it. The login is in and the call woke,
        // so a failed alarm write doesn't fail the answer: it restarts the object, whose start arms the alarm again.
        void this.#alarm
          .schedule({ ...this.#harness.wake(), active: true })
          .catch(() => this.ctx.abort("Alarm write failed"));
        return { ok: true, data: made };
      } finally {
        if (!delivered) undo();
      }
    });
  }

  vaultAnswerSecretRequest(
    id: string,
    { action, secret }: VaultApprovalSubmission,
  ): Promise<VaultResult<VaultItem>> {
    return this.#withVault(async (vault) => {
      const approvals = this.#approvals;
      const ended = {
        ok: false,
        kind: "missing",
        reason: "That approval was already answered or has ended.",
      } as const;
      const pending = approvals?.list.find((approval) => approval.id === id);
      const request = pending?.secretRequest;
      const now = Date.now();
      if (
        approvals === undefined ||
        pending === undefined ||
        request?.kind !== "secret" ||
        (pending.expiresAt !== undefined && pending.expiresAt <= now) ||
        !approvalsIn(this.#activity.value).some((ref) => ref.id === id)
      )
        return ended;

      const archived = await this.#harness.commit(
        (tx) => archivedRefusal(tx, pending.conversationId),
        BACKGROUND_CONTEXT,
      );
      if (archived !== undefined) return { ...ended, reason: archived };
      if (vault.lock.state === "locked")
        return { ok: false, kind: "locked", reason: vault.lock.reason };

      const locked = action === "save_locked";
      const inputPolicy = secret.policy;
      const checked = checkPolicy(
        locked &&
          typeof inputPolicy === "object" &&
          inputPolicy !== null &&
          !Array.isArray(inputPolicy)
          ? { ...inputPolicy, botAccess: "none", bots: [] }
          : inputPolicy,
      );
      if (!checked.ok) return { ok: false, kind: "invalid", reason: checked.reason };
      const { policy } = checked;
      if (
        !locked &&
        (policy.botAccess === "none" ||
          !policy.bots.includes(request.botId) ||
          (policy.botAccess === "auto" &&
            !policy.methods.every((method) => READ_METHODS.includes(method))))
      ) {
        return {
          ok: false,
          kind: "invalid",
          reason:
            "Grant access to the requesting bot and use automatic access only for GET and HEAD.",
        };
      }

      // Arm recovery before creating the secret. The input gate serializes concurrent saves and denials.
      await this.#alarm.schedule({ ...this.#harness.wake(), active: true });
      const created = await vault.saveBotSecret({ ...secret, policy });
      if (!created.ok) return created;
      let delivered = false;
      try {
        if (vault.botSecret(created.id) === undefined) {
          throw new Error("The saved metadata couldn't be read");
        }
        const at = Date.now();
        if (pending.expiresAt !== undefined && pending.expiresAt <= at) return ended;
        // Pi Durable commits on its own queue. If delivery fails, remove only the new Vault row.
        const result = await resolveApproval(
          this.#harness,
          this.#activity.value,
          id,
          locked
            ? {
                decision: "deny",
                note: "Saved locked in Vault; configure its policy in Vault before using it.",
                decidedBy: "web",
              }
            : { decision: "approve", secretId: created.id, decidedBy: "web" },
          at,
          BACKGROUND_CONTEXT,
        );
        if (result.kind !== "resolved") return ended;
        delivered = true;
        // Saving the value the bot asked for is the owner's first-use approval of a site (MIPI-116), unless the card
        // was warned (`savedApproval`).
        const saved = vault.botSecret(created.id)?.policy;
        const approved = locked || saved === undefined ? undefined : savedApproval(request, saved);
        if (approved !== undefined) vault.approveHost(created.id, approved);
        approvals.answered(id);
        const item = vault.botSecret(created.id);
        if (item === undefined) throw new Error("The saved metadata couldn't be read");
        return { ok: true, data: { item } };
      } finally {
        if (!delivered) vault.removeBotSecret(created.id);
      }
    });
  }

  vaultUpdateBotSecret(id: string, patch: BotSecretPatch): Promise<VaultResult<VaultItem>> {
    return this.#withVault((vault) => vault.updateBotSecret(id, patch));
  }

  vaultDeleteBotSecret(id: string): Promise<VaultResult<null>> {
    return this.#withVault(async (vault) =>
      vault.removeBotSecret(id)
        ? { ok: true, data: null }
        : vault.botSecret(id)?.policy.oauth !== undefined
          ? {
              ok: false,
              kind: "invalid",
              reason: "A connected OAuth sign-in is removed where it was connected.",
            }
          : { ok: false, kind: "missing", reason: "No such bot secret" },
    );
  }

  vaultReadAudit(id: string, query: SecretAuditQuery): Promise<VaultResult<VaultAudit>> {
    return this.#withVault(async (vault) => {
      const rows = vault.readSecretAudit(id, query);
      return rows === undefined
        ? { ok: false, kind: "missing", reason: "No such bot secret" }
        : { ok: true, data: { rows } };
    });
  }

  vaultPersonalStatus() {
    return this.#withVault(async (vault) => ({ ok: true, data: vault.personalStatus() }));
  }

  vaultListPersonal() {
    return this.#withVault(async (vault) => ({
      ok: true,
      data: { items: vault.listPersonalItems() },
    }));
  }

  vaultWipePersonalKeys() {
    return this.#withVault(async (vault) => vault.wipePersonalKeys());
  }

  vaultMovePersonalLogin(id: string, input: NewBotSecret): Promise<VaultResult<VaultItem>> {
    return this.#withVault(async (vault) => {
      const checked = checkPolicy(input.policy);
      if (!checked.ok) return { ok: false, kind: "invalid", reason: checked.reason };
      const ownHosts = await this.#harness.commit(
        async (tx) => [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
        BACKGROUND_CONTEXT,
      );
      const site = loginSiteCheck(checked.policy.hosts[0] ?? "", ownHosts);
      if (!site.ok) return { ok: false, kind: "invalid", reason: site.reason };
      return vault.movePersonalLogin(id, input);
    });
  }

  vaultDeletePersonal(id: string) {
    return this.#withVault(async (vault) => vault.removePersonalItem(id));
  }

  /** The vault's status; before it opened (refused, maintenance), what is stored, read without writing. */
  #vaultStatus(): VaultStatus {
    const vault = this.#composition?.vault;
    if (vault !== undefined && this.#state.kind === "open") return vault.status();
    const state = this.#state;
    return {
      state: "locked",
      reason:
        state.kind === "refused"
          ? `the agent isn't open: ${state.reason}`
          : state.kind === "maintenance"
            ? `the agent is in maintenance (${state.mode})`
            : "the vault hasn't opened",
      ...readVaultRows(this.ctx.storage.sql),
    };
  }

  /**
   * The diagnostic events as stored (COD-216), oldest first. Readable in every state, maintenance too: it writes
   * nothing. The admin API and the live tail come with COD-235.
   */
  diagEvents(query: DiagQuery = {}): readonly DiagEvent[] {
    return this.#diag.read(query);
  }

  /**
   * The admin events route (`GET /api/admin/events`, COD-235): the stored events and the agent's health, in every
   * state. Writes nothing: no pending alarm loss is flushed, and the log is only read.
   */
  adminEvents(query: DiagQuery = {}): Promise<DiagSnapshot> {
    return this.#diagSnapshot(query);
  }

  async #diagSnapshot(query: DiagQuery): Promise<DiagSnapshot> {
    // The health first, so the events read after it include anything emitted while it was read.
    const health = await this.#diagHealth();
    return { events: this.#diag.read(query), health };
  }

  async #diagHealth(): Promise<DiagHealth> {
    const state = this.#state;
    const meta = readMeta(this.ctx.storage.sql);
    let alarmAt: number | null = null;
    try {
      alarmAt = await this.ctx.storage.getAlarm();
    } catch (error) {
      reportError("Reading the alarm for diagnostics failed", error);
    }
    const lostAt = Number(meta.alarm_lost_at);
    const health: DiagHealth = {
      state: state.kind,
      ...(state.kind === "refused" ? { reason: state.reason } : {}),
      ...(state.kind === "maintenance" ? { reason: state.mode } : {}),
      ...(alarmAt === null ? {} : { alarmAt }),
      ...(Number.isFinite(lostAt) && lostAt > 0 ? { alarmLostAt: lostAt } : {}),
      overdueSchedules: 0,
    };
    if (state.kind !== "open") return health;
    try {
      const heartbeat = await readHeartbeat(
        this.#harness,
        this.ctx.storage.sql,
        this.#composition!.extensions.active.flatMap(({ schedules }) => schedules ?? []),
        Date.now(),
      );
      return {
        ...health,
        ...(heartbeat.held === undefined ? {} : { held: heartbeat.held }),
        ...(heartbeat.heldUntil === undefined ? {} : { heldUntil: heartbeat.heldUntil }),
        overdueSchedules: heartbeat.overdue.length,
        ...(heartbeat.lastProactiveRun === undefined
          ? {}
          : { lastProactiveRun: heartbeat.lastProactiveRun }),
      };
    } catch (error) {
      reportError("Reading the heartbeat for diagnostics failed", error);
      return health;
    }
  }

  /** A text binding of the lane: a variable or a secret. */
  #readEnv(name: string): string | undefined {
    const value: unknown = (this.env as unknown as Record<string, unknown>)[name];
    return typeof value === "string" ? value : undefined;
  }

  /**
   * Opens the active extensions' gateways (MIPI-153) once the agent is open, and sets the one WebSocket auto-response
   * one may declare (or clears an earlier build's). A gateway that fails to open leaves the rest of the agent running;
   * its requests and sockets are then refused as unavailable.
   */
  #openGateways(composition: AgentComposition): void {
    const { gateways } = composition;
    const auto = gateways.autoResponse;
    this.ctx.setWebSocketAutoResponse(
      auto === undefined
        ? undefined
        : new WebSocketRequestResponsePair(auto.request, auto.response),
    );
    try {
      this.#gateways = gateways.open((owner) => {
        const source = `ext:${owner}`;
        const ownerTag = gatewayOwnerTag(owner);
        return {
          sql: this.ctx.storage.sql,
          readEnv: (name) => this.#readEnv(name),
          diag: { emit: (event) => this.#diag.emit({ ...event, source }) },
          harness: this.#harness,
          accept: (socket, tags) =>
            this.ctx.acceptWebSocket(socket, gatewaySocketTags(owner, tags)),
          sockets: (tag) =>
            this.ctx
              .getWebSockets(ownerTag)
              .filter(
                (socket) =>
                  socket.readyState === WebSocket.READY_STATE_OPEN &&
                  (tag === undefined || this.ctx.getTags(socket).includes(tag)),
              ),
          tags: (socket) => this.ctx.getTags(socket).slice(1),
          autoResponseAt: (socket) => this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime(),
        };
      });
    } catch (error) {
      this.#gateways = undefined;
      reportError("Opening the gateways failed", error);
      this.#diag.emit({
        level: "error",
        source: "do",
        kind: "gateway.open",
        outcome: "fault",
        summary: `The gateways failed to open: ${errorText(error)}`,
      });
    }
  }

  /**
   * The admin API's call to a gateway (MIPI-153, `/api/admin/gateways/<owner>/…`): headless setup such as pairing.
   * The Worker lets only the deploy service token through.
   */
  async gatewayAdmin(
    owner: string,
    request: GatewayAdminRequest,
  ): Promise<{ readonly status: number; readonly json: string }> {
    const { status, body } = await this.#gatewayAdmin(owner, request);
    // JSON text over RPC: the reply's body is whatever the gateway answers.
    return { status, json: JSON.stringify(body) };
  }

  async #gatewayAdmin(owner: string, request: GatewayAdminRequest): Promise<GatewayAdminReply> {
    this.#flushPendingAlarmLost();
    await this.#reopenIfStaleExport();
    if (this.#state.kind !== "open") {
      return {
        status: 503,
        body: {
          error: this.#state.kind === "maintenance" ? "Maintenance in progress" : "Unavailable",
        },
      };
    }
    const runtime = this.#gateways?.get(owner);
    if (runtime === undefined) {
      return this.#composition?.gateways.isActive(owner) === true
        ? { status: 503, body: { error: "Unavailable" } }
        : { status: 404, body: { error: "Not found" } };
    }
    try {
      return await runtime.admin(request);
    } catch (error) {
      reportError("A gateway's admin call failed", error, { owner, method: request.method });
      return { status: 503, body: { error: `Failed: ${errorText(error)}` } };
    }
  }

  /** Runs `work` on the gateway that owns `socket`, or closes the socket when that gateway isn't running. */
  async #onGatewaySocket(
    owner: string,
    socket: WebSocket,
    work: (runtime: GatewayRuntime) => Promise<void>,
  ): Promise<void> {
    const runtime = this.#state.kind === "open" ? this.#gateways?.get(owner) : undefined;
    if (runtime === undefined) {
      try {
        socket.close(1012, "Unavailable");
      } catch {
        // Already closed.
      }
      return;
    }
    try {
      await work(runtime);
    } catch (error) {
      reportError("A gateway socket event failed", error, { owner });
    }
  }

  /** Core, the built-in extensions and the profile table, configured from the bindings. Throws on a conflict. */
  #compose(): AgentComposition {
    const composition = composeMipi({
      diag: this.#diag,
      ownerId: this.ctx.id.toString(),
      modelId: this.env.MIPI_MODEL,
      modelDefaults: () => this.#modelDefaults,
      profile: profileOrDefault(this.env.MIPI_PROFILE),
      webPushEnabled: () => this.#webPush?.enabled() ?? false,
      readEnv: (name) => this.#readEnv(name),
      readBinding: (name) => (this.env as unknown as Record<string, unknown>)[name],
      browserMeter: this.#browserMeter,
      // Core verifies and budgets every tool image on every lane; plug images roll out separately, in the plugs extension.
      toolImages: this.#images,
      // The extension's own tools and routes reach its gateway's sockets (MIPI-153), only while the agent is open.
      gateway: (owner) => (this.#state.kind === "open" ? this.#gateways?.get(owner) : undefined),
      vault: (providers) => new Vault(this.ctx.storage.sql, { providers, diag: this.#diag }),
    });
    for (const replacement of composition.extensions.replacements) {
      console.log(JSON.stringify({ message: "Replaced a built-in extension", ...replacement }));
    }
    return composition;
  }

  /** Starts an export: closes the harness, pauses everything, and returns the header. Works on refused data too. */
  async exportBegin(): Promise<ExportHeader> {
    const refuseBusy = () => {
      // An abandoned export doesn't block a new one; a running restore does.
      if (
        this.#state.kind === "maintenance" &&
        !(this.#state.mode === "export" && isStaleExport(readMeta(this.ctx.storage.sql)))
      ) {
        throw new Error(`A ${this.#state.mode} is already running`);
      }
    };
    refuseBusy();
    // Before anything closes: data the export can't copy is refused while the agent keeps running.
    assertExportable(this.ctx.storage.sql);
    await this.#closeForMaintenance();
    return this.#exclusive(async () => {
      refuseBusy();
      // Before the agent enters maintenance (no writes after that) and before the fingerprint is taken.
      this.#diag.emit({
        level: "info",
        source: "do",
        kind: "maintenance.export_begin",
        outcome: "ok",
        summary: "An export began; the agent is closed until it ends",
      });
      writeMeta(this.ctx.storage.sql, {
        maintenance: "export",
        maintenance_started_at: String(Date.now()),
      });
      this.#state = { kind: "maintenance", mode: "export" };
      // No alarm while exporting: the run that began the export ends it.
      await this.ctx.storage.deleteAlarm();
      this.#exportFingerprint = fingerprint(this.ctx.storage.sql);
      return exportHeader(this.ctx.storage.sql);
    });
  }

  exportPage(cursor: ExportCursor | undefined): ExportPage {
    this.#requireMaintenance("export");
    return exportPage(this.ctx.storage.sql, readSchema(this.ctx.storage.sql), cursor);
  }

  /**
   * Ends an export and reopens the agent. `consistent` is false when anything wrote during the export (the
   * fingerprint changed), or when that can't be checked (the object restarted mid-export): the export must then be
   * thrown away and taken again.
   */
  async exportEnd(): Promise<{ readonly consistent: boolean }> {
    return this.#exclusive(async () => {
      this.#requireMaintenance("export");
      const consistent =
        this.#exportFingerprint !== undefined &&
        fingerprint(this.ctx.storage.sql) === this.#exportFingerprint;
      this.#exportFingerprint = undefined;
      writeMeta(this.ctx.storage.sql, {
        maintenance: undefined,
        maintenance_started_at: undefined,
      });
      await this.#start();
      // After the reopen: maintenance is over, so the event is stored.
      this.#diag.emit({
        level: consistent ? "info" : "warn",
        source: "do",
        kind: "maintenance.export_end",
        outcome: consistent ? "ok" : "fault",
        summary: consistent
          ? "The export ended consistent"
          : "The export ended inconsistent: something wrote during it, so it must be taken again",
        detail: { consistent },
      });
      return { consistent };
    });
  }

  /**
   * Starts a restore: wipes this object and recreates the export's schema. The `restoring` flag is written first and
   * cleared last (by `restoreEnd`), so an object that restarts halfway stays closed instead of opening partial data.
   * `confirm` must repeat the export's MiPi version.
   */
  async restoreBegin(header: ExportHeader, confirm: string): Promise<void> {
    const expected = header.meta.app_version ?? "unknown";
    if (confirm !== expected) {
      throw new Error(`Confirm the restore by passing the export's version: ${expected}`);
    }
    if (this.#state.kind === "maintenance" && this.#state.mode === "export") {
      throw new Error("An export is running");
    }
    await this.#closeForMaintenance();
    await this.#exclusive(async () => {
      if (this.#state.kind === "maintenance" && this.#state.mode === "export") {
        throw new Error("An export is running");
      }
      const sql = this.ctx.storage.sql;
      writeMeta(sql, {
        restoring: "1",
        maintenance: "restore",
        maintenance_started_at: String(Date.now()),
      });
      this.#state = { kind: "maintenance", mode: "restore" };
      await this.ctx.storage.deleteAll();
      // The diagnostic table went with everything else; the next event made after the restore makes it again.
      this.#diag.reset();
      writeMeta(sql, { ...header.meta, restoring: "1", maintenance: "restore" });
      restoreSchema(sql, header);
    });
  }

  restoreRows(rows: readonly ExportRow[]): void {
    this.#requireMaintenance("restore");
    const sql = this.ctx.storage.sql;
    restoreRows(sql, readSchema(sql), rows);
  }

  /** Ends a restore once every row is in (checked against the export's counts), then runs the startup guard. */
  async restoreEnd(expectedRows: Readonly<Record<string, number>>): Promise<AdminStatus> {
    await this.#exclusive(async () => {
      this.#requireMaintenance("restore");
      const sql = this.ctx.storage.sql;
      const actual = rowCounts(sql);
      // An older build's export counts the diagnostic log too; the restore leaves it out (`restoreRows`).
      const tables = new Set(
        [...Object.keys(actual), ...Object.keys(expectedRows)].filter(
          (table) => !isUnexportedTable(table),
        ),
      );
      const mismatched = [...tables].filter(
        (table) => (actual[table] ?? 0) !== (expectedRows[table] ?? 0),
      );
      if (mismatched.length > 0) {
        throw new Error(`Restored rows don't match the export: ${mismatched.join(", ")}`);
      }
      writeMeta(sql, {
        restoring: undefined,
        maintenance: undefined,
        maintenance_started_at: undefined,
      });
      await this.#start();
    });
    return this.adminStatus();
  }

  /**
   * Rolls this object's storage back to a point-in-time bookmark, then restarts it (Cloudflare applies the bookmark
   * on the next start). The call itself ends with the object's reset.
   */
  async restoreBookmark(bookmark: string, confirm: string): Promise<never> {
    if (confirm !== bookmark.slice(0, 8)) {
      throw new Error("Confirm the bookmark restore by passing its first 8 characters");
    }
    await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
    this.ctx.abort("Restoring a point-in-time bookmark");
    throw new Error("Restarting to apply the bookmark");
  }

  /**
   * Runs `work` with every other event held back. A throw inside `blockConcurrencyWhile` resets the whole object,
   * so errors are carried out and thrown after it instead.
   */
  async #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const outcome = await this.ctx.blockConcurrencyWhile(
      async (): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
        try {
          return { ok: true, value: await work() };
        } catch (error) {
          return { ok: false, error };
        }
      },
    );
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  /** An object that stayed in memory through an abandoned export opens again on the next request. */
  async #reopenIfStaleExport(): Promise<void> {
    if (this.#state.kind !== "maintenance" || this.#state.mode !== "export") return;
    if (!isStaleExport(readMeta(this.ctx.storage.sql))) return;
    await this.#exclusive(async () => {
      if (this.#state.kind === "maintenance" && this.#state.mode === "export") {
        this.#exportFingerprint = undefined;
        await this.#start();
      }
    });
  }

  #requireMaintenance(mode: "export" | "restore"): void {
    if (this.#state.kind !== "maintenance" || this.#state.mode !== mode) {
      throw new Error(`No ${mode} is running`);
    }
  }

  /** The caps this lane is deployed with: what applies until the owner sets their own (MIPI-180). */
  #laneCaps(): LaneCaps {
    return {
      run: parseDailyRunCap(this.env.MIPI_DAILY_RUN_CAP).cap,
      spend: parseSpendCap(this.env.MIPI_DAILY_SPEND_CAP).cap,
    };
  }

  /**
   * Puts the daily run cap in force: the owner's, or else the lane's (`MIPI_DAILY_RUN_CAP`). An invalid lane value is
   * reported and the default used.
   */
  async #applyDailyRunCap(harness: Harness): Promise<void> {
    const { cap, invalid } = parseDailyRunCap(this.env.MIPI_DAILY_RUN_CAP);
    if (invalid !== undefined) {
      reportError("MIPI_DAILY_RUN_CAP is not a whole number", new Error(`Got "${invalid}"`), {
        using: cap,
      });
    }
    await harness.commit((tx) => setRunCap(tx, cap, Date.now()), BACKGROUND_CONTEXT);
  }

  /**
   * Puts the spend cap in force (the owner's, or else the lane's `MIPI_DAILY_SPEND_CAP`) and stores the pause switch
   * (`MIPI_PAUSED`) where tasks read them (M9). An invalid lane cap is reported and means none; an invalid pause value is
   * reported and pauses.
   */
  async #applySpendSettings(harness: Harness): Promise<void> {
    const { cap, invalid } = parseSpendCap(this.env.MIPI_DAILY_SPEND_CAP);
    if (invalid !== undefined) {
      reportError(
        "MIPI_DAILY_SPEND_CAP is not an amount of dollars",
        new Error(`Got "${invalid}"`),
        {
          using: "no cap",
        },
      );
    }
    const pause = parsePaused(this.env.MIPI_PAUSED);
    if (pause.invalid !== undefined) {
      reportError("MIPI_PAUSED is neither on nor off", new Error(`Got "${pause.invalid}"`), {
        using: "paused",
      });
    }
    await harness.commit(async (tx) => {
      const state = await tx.doc(Spend);
      // The first start with the cap: today's count starts now, not at the first reminder or message to come.
      if (state.lastTotal === undefined) await measureSpend(tx, Date.now());
      await setSpendCap(tx, cap, Date.now());
      if (pause.paused && state.paused !== true) state.paused = true;
      if (!pause.paused && state.paused !== undefined) delete state.paused;
    }, BACKGROUND_CONTEXT);
  }

  /** The owner's change of the daily caps (MIPI-180): stored and in force at once, and what waited for one looks again. */
  async #updateDailyCaps({ dailyRunCap, dailySpendCap }: DailyCapsChange): Promise<void> {
    const problem =
      (dailyRunCap?.kind === "value" ? runCapProblem(dailyRunCap.value) : undefined) ??
      (dailySpendCap?.kind === "value" ? spendCapProblem(dailySpendCap.value) : undefined);
    if (problem !== undefined) throw new Error(problem);
    const lane = this.#laneCaps();
    await this.#settingsUpdates.run("defaults", () =>
      this.#harness.commit(async (tx) => {
        const now = Date.now();
        if (dailyRunCap !== undefined) await setRunCap(tx, lane.run, now, dailyRunCap);
        if (dailySpendCap !== undefined) {
          await measureSpend(tx, now);
          await setSpendCap(
            tx,
            lane.spend,
            now,
            dailySpendCap.kind === "value"
              ? { kind: "value", value: Math.round(dailySpendCap.value * 100) / 100 }
              : dailySpendCap,
          );
        }
      }, BACKGROUND_CONTEXT),
    );
    // Any change, since the lane's own cap can be the higher one. Not awaited: the cap is saved whatever comes of it.
    const answers = this.#answers;
    if (answers !== undefined) {
      this.ctx.waitUntil(
        answers
          .releaseHeldReplies()
          .catch((error) => reportError("Releasing held bot replies failed", error)),
      );
    }
  }

  #readUsage(): Promise<UsageReadout> {
    return readUsage(this.#harness, this.#providerUsage, Date.now(), {
      laneCaps: this.#laneCaps(),
      isUnpriced: this.#isUnpriced,
    });
  }

  readonly #isUnpriced = (provider: string, modelId: string): boolean =>
    this.#providers?.isUnpriced(provider, modelId) === true;

  #flushPendingAlarmLost(): void {
    const at = this.#pendingAlarmLost;
    if (at === undefined) return;
    writeMeta(this.ctx.storage.sql, { alarm_lost_at: String(at) });
    this.#pendingAlarmLost = undefined;
    reportError("The agent's alarm was missing at startup", new Error("Lost alarm"), { at });
    this.#diag.emit({
      level: "warn",
      source: "do",
      kind: "alarm.lost",
      outcome: "fault",
      summary: "The agent's alarm was missing at startup",
      ts: at,
      detail: { at },
    });
  }

  async #initialize(checkAlarm: boolean): Promise<void> {
    // A fallback before anything can throw: an object whose open or recovery fails is started again.
    const fallback = Date.now() + HEARTBEAT_MS;
    const alarmBeforeStart = await this.ctx.storage.getAlarm();
    if (alarmBeforeStart === null || alarmBeforeStart > fallback) {
      await this.ctx.storage.setAlarm(fallback);
    }

    const storage = await openDurableObjectSqliteStorage(this.ctx.storage);
    const composition = this.#composition ?? this.#compose();
    const { options, profiles } = composition;
    this.#modelDefaults = {};
    this.#models = options.models as MutableModels;
    // A reopen keeps the runtime: the models it changed are the same object, and their defaults are known only to it.
    if (this.#providers?.target !== this.#models)
      this.#providers = new ProviderRuntime(
        this.#models,
        (id) => composition.vault?.providerKey(id) ?? Promise.resolve(undefined),
        composition.modelPayload,
      );
    const providers = this.#providers;
    const read = (name: string) => this.#setting(name);
    this.#modelList = new ModelList(
      composition.providers.modelSources(read),
      fetch,
      this.#diag,
      providers,
      (id) => composition.vault?.providerKey(id) ?? Promise.resolve(undefined),
      (id, outcome) => this.#noteConnection(id, outcome.ok ? undefined : outcome.reason),
    );
    // The usage meter reads with the same Vault-first key as the model seam and the live model list, and skips a
    // provider the owner turned off, as the live model list does.
    this.#providerUsage = new ProviderUsageCache(
      composition.providers.usageSources(read),
      fetch,
      this.#diag,
      (id) => composition.vault?.providerKey(id) ?? Promise.resolve(undefined),
      (id) => providers.models(id) !== undefined,
      (id) => providers.endpoint(id),
    );
    const harness = await Harness.open(
      storage,
      {
        ...options,
        // `kind` says what happened, e.g. `task_faulted` or `task_interrupted`, with the task and extension.
        onReport: ({ error, ...report }) => {
          reportError("Harness reported a failure", error, report);
          this.#diag.emit(harnessReportEvent(report, error));
        },
        // Called after open and whenever the next wake changes. With `onWake`, the Harness keeps no timer for
        // sleeps: the alarm calls `resume()`. A failed alarm write resets the object; it arms again on restart.
        onWake: (wake) =>
          void this.#alarm.schedule(wake).catch(() => this.ctx.abort("Alarm write failed")),
      },
      BACKGROUND_CONTEXT,
    );

    // A storage error closes the harness. Reset the object so the next event reopens it.
    void harness.closed.then((end) => {
      if (end.kind !== "failed") return;
      this.#diag.emit({
        level: "error",
        source: "harness",
        kind: "harness.failed",
        outcome: "fault",
        summary: "The harness failed and closed; the object resets",
      });
      this.ctx.abort("Harness failed");
    });

    let activity: WatchHandle<TaskGraph> | undefined;
    try {
      this.#harness = harness;
      bindLimitRecorder(
        composition.limitExtension,
        harness,
        composition.providers,
        this.#providerUsage,
        Date.now,
        (error, provider) => reportError("Recording a provider limit failed", error, { provider }),
        this.#diag,
      );
      // Tasks (scheduled deliveries) read the owner's time zone from the session, not from module state.
      const timeZone = this.env.MIPI_TIMEZONE;
      await harness.commit(async (tx) => {
        const settings = await tx.doc(AgentSettings);
        if (settings.timeZone !== undefined && !knownZone(settings.timeZone))
          delete settings.timeZone;
        if (settings.timeZone === undefined && timeZone !== undefined && knownZone(timeZone))
          settings.timeZone = zoneName(timeZone);
      }, BACKGROUND_CONTEXT);
      const agentSettings = await harness.snapshot(AgentSettings, BACKGROUND_CONTEXT);
      this.#modelDefaults = agentSettings ?? {};
      // The owner's providers and models, before any door lists or picks a model.
      this.#applyProviderConfig(
        withChosenLists(
          storedProviderConfig(
            await harness.snapshot(ProviderConfigDoc, BACKGROUND_CONTEXT),
            agentSettings?.ownHosts ?? [],
            (error) => reportError("A stored provider setting was left out", error),
          ),
          providers.defaultOn(),
          [agentSettings?.defaultModel ?? composition.fallbackModel],
        ),
      );
      // Pending approvals (COD-173), read off the task graph for the web list and owner notices.
      const approvals = new ApprovalWatch({
        harness,
        delivery: composition.connectors.delivery,
        tools: composition.extensions.tools,
        describeContext: async (conversationId) => {
          const botId = await harness.commit(
            (tx) => resolveBotId(tx, conversationId),
            BACKGROUND_CONTEXT,
          );
          return {
            secretName: (id) => composition.vault?.secretName(id),
            secretAccount: (id) => composition.vault?.secretAccount(id),
            secretAccess: (id) => composition.vault?.secretAccess(id),
            secretHeader: (id) => composition.vault?.secretHeader(id),
            secretHostApproved: (id, host) =>
              composition.vault?.secretHostApproved(id, host) === true,
            secretHostless: (id) => composition.vault?.secretHostless(id) === true,
            secretNameShared: (id) => composition.vault?.loginNameShared(id) === true,
            ...(botId === undefined ? {} : { botId }),
            // What the turn is, so a secret or login card can warn (MIPI-116, MIPI-117), and the hosts the chat holds
            // private data from (MIPI-119).
            ...(await harness.commit(async (tx) => {
              const facts = await turnFacts(
                tx,
                composition.connectors.origins,
                composition.extensions.untrustedTools,
                conversationId,
              );
              return {
                turn: {
                  untrustedRun: facts.untrustedRun,
                  notFromOwner: facts.nonOwnerInput || facts.automated,
                },
                privateOrigins: facts.privateOrigins,
              };
            }, BACKGROUND_CONTEXT)),
          };
        },
        diag: this.#diag,
        watched: () => this.#watched(),
        origins: composition.connectors.origins,
        now: Date.now,
        // A notice cut off by a close for maintenance is told again from the graph at the next open.
        report: (error) => {
          if (this.#harness === harness && this.#closing === undefined) {
            reportError("Telling the owner about an approval failed", error);
          }
        },
        // Every tab sees the list change: the card where it was asked, a dot on its bot everywhere else.
        onList: (list) =>
          this.#broadcast({ type: "approvals.list", approvals: list.map(wireApprovalSummary) }),
      });
      this.#approvals = approvals;
      const workers = new WorkerWatch({
        read: () =>
          harness.commit(
            (tx) => readWork(tx, composition.connectors.summaries, this.#openConversations()),
            BACKGROUND_CONTEXT,
          ),
        summaryKinds: composition.connectors.summaries.docKinds,
        open: () => this.#openConversations(),
        watched: () => this.#connections().length > 0,
        onList: (work) => {
          if (this.#harness === harness) this.#broadcast(workFrame(work), this.#connecting);
        },
        report: (error) => {
          if (this.#harness === harness && this.#state.kind === "open") {
            reportError("Refreshing the bots' work failed", error);
          }
        },
      });
      this.#workers = workers;
      activity = await harness.watchTaskGraph(BACKGROUND_CONTEXT);
      this.#activity = activity;
      // A watch delivers only later frames: what is pending at open comes from its value.
      this.ctx.waitUntil(approvals.seed(activity.value, BACKGROUND_CONTEXT));
      activity.start(async (call) => {
        if (call.kind !== "value") return;
        this.#broadcast({ type: "session.activity", activity: call.value });
        this.ctx.waitUntil(approvals.observe(call.value, BACKGROUND_CONTEXT));
      });
      // Subagents are created by background tool tasks, not client commands.
      // Notify connected clients when their conversation records are committed.
      harness.observeCommits({
        advance: (publication) => {
          // Each source decides which commits make it look again (`WakeSource.observes`).
          this.#wakeSources.observe(publication);
          // A message waiting to steer a run is read at once, not after the whole answer (MIPI-157).
          composition.pauses.observe(publication);
          const refreshed = workers.observe(publication);
          if (refreshed !== undefined) this.ctx.waitUntil(refreshed);
          // Each conversation's newest stored entry: the list's unread dots, from the commit itself (COD-197).
          const heads = new Map<number, number>();
          for (const change of publication.changes) {
            if (
              change.type === "document" &&
              change.kind === "change" &&
              change.record.kind === AGENT_SETTINGS_KIND
            ) {
              // The published settings revision is immutable, committed, and available to synchronous policy reads.
              this.#modelDefaults = change.value as Readonly<AgentDefaults>;
            }
            if (change.type === "entry") {
              const { conversationId, id } = change.value;
              heads.set(conversationId, Math.max(id, heads.get(conversationId) ?? 0));
            }
            if (change.type !== "conversation" || change.value.owner === undefined) continue;
            this.#broadcast({
              type: "conversation.created",
              conversation: conversationSummary(change.value),
            });
          }
          for (const [conversationId, latestEntryId] of heads) {
            this.#broadcast({ type: "conversation.head", conversationId, latestEntryId });
          }
          const botsChanged = publication.changes.some(
            (change) =>
              (change.type === "document" && change.record?.kind === BOT_LIST_CHANGE) ||
              (change.type === "conversation" && change.value.owner === undefined),
          );
          // Spend and provider limits decide the holds a snapshot carries (MIPI-81). Most spend commits change
          // nothing a door shows, so these broadcast only when the holds themselves change.
          const holdsMayChange = publication.changes.some(
            (change) =>
              change.type === "document" &&
              (change.record?.kind === AGENT_SETTINGS_KIND ||
                change.record?.kind === SPEND_DOC_KIND ||
                change.record?.kind === PROVIDER_LIMIT_DOC_KIND),
          );
          if (this.#connections().length > 0 && holdsMayChange && !botsChanged) {
            this.ctx.waitUntil(
              this.#broadcastHoldsChange(harness).catch((error) => {
                if (this.#harness === harness && this.#state.kind === "open") {
                  reportError("Refreshing the web holds failed", error);
                }
              }),
            );
          }
          if (this.#connections().length > 0 && botsChanged) {
            this.ctx.waitUntil(
              Promise.resolve()
                .then(async () => {
                  if (this.#harness !== harness || this.#state.kind !== "open") return;
                  const archived =
                    (await harness.snapshot(Bots, BACKGROUND_CONTEXT))?.archived ?? {};
                  if (this.#harness !== harness || this.#state.kind !== "open") return;
                  // Archived by a tool (`archive_bot`), say: its watchers move. A read-only view stays (`readOnly`).
                  await this.#leaveArchived(
                    Object.keys(archived).map(Number) as ConversationId[],
                    harness,
                  );
                  if (this.#harness === harness && this.#state.kind === "open") {
                    await this.#broadcastSessionSnapshot();
                  }
                })
                .catch((error) => {
                  if (this.#harness === harness && this.#state.kind === "open") {
                    reportError("Refreshing the web bot list failed", error);
                  }
                }),
            );
          }
        },
        end: () => {},
      });
      // MiPi, once: before any door reads a binding, so every door reaches it (COD-197).
      if (await ensureBots(harness, profiles, Date.now())) {
        console.log(JSON.stringify({ message: "Made the main bot and archived older chats" }));
      }
      // Before anything runs: every conversation offers its profile's tools (older ones may lack them).
      const synced = await syncProfileTools(harness, profiles);
      if (synced.length > 0) {
        console.log(
          JSON.stringify({
            message: "Gave conversations their profile's tools",
            conversations: synced,
          }),
        );
      }
      // Check the lane's VAPID keys before startup notices can go to Web Push.
      const publicKey = this.#setting("VAPID_PUBLIC_KEY");
      const webPush = new WebPushRuntime({
        harness,
        config: readVapidConfig({
          publicKey,
          privateKey: this.#setting("VAPID_PRIVATE_KEY"),
          subject: this.#setting("VAPID_SUBJECT"),
        }),
        ...(publicKey === undefined ? {} : { publicKey }),
        diag: this.#diag,
        report: reportError,
        onWakeChange: () =>
          void this.#alarm
            .schedule(harness.wake())
            .catch(() => this.ctx.abort("Alarm write failed")),
      });
      this.#webPush = webPush;
      // Before anything runs: chats on a model an update removed move to the default (MIPI-105).
      const retired = await replaceRetiredModels({
        harness,
        models: this.#models,
        isRetired: (ref) => isRetiredModel(ref, (provider, id) => providers.isCustom(provider, id)),
        fallback: composition.fallbackModel,
        catalog: catalogFingerprint(builtinCatalogIds()),
        delivery: composition.connectors.delivery,
        diag: this.#diag,
        now: Date.now(),
        context: BACKGROUND_CONTEXT,
      });
      if (
        retired.blocked === undefined &&
        (retired.moved.size > 0 || retired.defaultReplaced !== undefined)
      ) {
        const settings = await harness.snapshot(AgentSettings, BACKGROUND_CONTEXT);
        this.#modelDefaults = settings ?? {};
        console.log(
          JSON.stringify({
            message: "Moved chats off retired models",
            moved: Object.fromEntries(retired.moved),
            ...(retired.to === undefined ? {} : { to: retired.to }),
          }),
        );
      }
      await this.#applyDailyRunCap(harness);
      await this.#applySpendSettings(harness);
      await this.#restoreViews();
      const profile = () => this.#ownerProfile;
      const telegram = new TelegramChannelRuntime({
        harness,
        get owner() {
          return profile().ownerName;
        },
        get timeZone() {
          return profile().timeZone;
        },
        profile: startingProfile("telegram", profileOrDefault(this.env.MIPI_PROFILE)),
        profiles,
        version: MIPI_VERSION,
        modelList: this.#modelList,
        send: botApiSender(this.#setting("TELEGRAM_BOT_TOKEN")),
        delivery: composition.connectors.delivery,
        armAlarm: () => this.#alarm.schedule({ ...harness.wake(), active: true }),
        onWakeChange: () =>
          void this.#alarm
            .schedule(harness.wake())
            .catch(() => this.ctx.abort("Alarm write failed")),
        onSubmitted: (conversationId, text) => this.#nameConversation(conversationId, text),
        report: reportError,
        diag: this.#diag,
      });
      this.#telegram = telegram;
      // Core's answer settlement: every door's inputs and every reminder, judged once and delivered through the doors.
      const answers = new AnswerSettlement({
        harness,
        connectors: composition.connectors,
        providers: composition.providers,
        untrustedTools: composition.extensions.untrustedTools,
        addressSources: composition.addressSources,
        // Telegram sends what was queued now, rather than at the next alarm.
        onQueued: () => telegram.refresh(),
        watched: () => this.#watched(),
        onWakeChange: () =>
          this.#alarm.schedule(harness.wake()).catch(() => this.ctx.abort("Alarm write failed")),
        report: reportError,
      });
      // Each part that needs the alarm, once. The alarm runs them in this order, after Pi Durable's resume: answers
      // first, so what they queue drains in the same alarm.
      this.#wakeSources.register(answers);
      this.#answers = answers;
      // The browser's container hours (MIPI-118 PR 3b): while a browser runs, the alarm looks when the meter passes
      // 80% and 100%, to tell the owner and to stop it. A run already going after a restart is found on the first look.
      const lane = composition.connectors.browsers;
      const browser = new BrowserControl({
        harness,
        lane,
        meter: this.#browserMeter,
        delivery: composition.connectors.delivery,
        report: reportError,
        answer: (approvalId, decision, note) =>
          this.#answerBrowserRequest(approvalId, decision, note),
      });
      this.#browser = browser;
      lane.onWakeChange(
        () =>
          void this.#alarm
            .schedule(harness.wake())
            .catch(() => this.ctx.abort("Alarm write failed")),
      );
      const browserMeter = new BrowserMeterSource(lane, browser, reportError);
      this.#wakeSources.register(browserMeter);
      this.#wakeSources.register({
        name: "Telegram door",
        wake: () => telegram.wake(),
        // Telegram windows, replies, deferred commands and sends that are due.
        run: () => telegram.recover(),
        // Core's settlement, a reminder or a notice queues Telegram messages in the door's outbox.
        observes: isTelegramChange,
        refresh: () => telegram.refresh(),
        close: () => telegram.close(),
      });
      this.#wakeSources.register(webPush);
      // A startup notice may have been queued before the source could observe its commit.
      webPush.refresh();
      // The capability shows once the keys are proven a pair: tabs already open hear it then.
      void webPush.enabled().then((on) => {
        if (on && this.#webPush === webPush && this.#state.kind === "open") {
          void this.#broadcastSessionSnapshot().catch((error) =>
            reportError("Announcing Web Push failed", error),
          );
        }
      });
      // The login card's temporary logins and grants (MIPI-117): gone when their run ends or their time is up.
      const vault = composition.vault;
      if (vault instanceof Vault) {
        const onWakeChange = () =>
          void this.#alarm
            .schedule(harness.wake())
            .catch(() => this.ctx.abort("Alarm write failed"));
        this.#wakeSources.register(
          new EphemeralSweeper({
            rows: vault,
            liveRun: (conversationId) =>
              harness.commit(
                (tx) => liveRunFirst(tx, conversationId as ConversationId),
                BACKGROUND_CONTEXT,
              ),
            onWakeChange,
            report: reportError,
          }),
        );
        // A new row (an in-flight OAuth sign-in has no run to end it, MIPI-139) wakes the alarm for its expiry.
        vault.onEphemeralWrite(onWakeChange);
      }
      // Then each extension's background work, in default order (today the memory pass).
      const prepares: Array<() => Promise<void>> = [];
      for (const extension of composition.extensions.active) {
        const sources =
          extension.wakeSources?.({
            harness,
            origins: composition.connectors.origins,
            models: this.#models,
            untrustedTools: composition.extensions.untrustedTools,
            onWakeChange: () =>
              void this.#alarm
                .schedule(harness.wake())
                .catch(() => this.ctx.abort("Alarm write failed")),
            report: reportError,
            diag: this.#diag,
          }) ?? [];
        for (const source of sources) {
          this.#wakeSources.register(source);
          const prepare = source.prepare;
          if (prepare !== undefined) prepares.push(() => prepare.call(source));
        }
      }
      const runControl = new RunControl({
        harness,
        origins: composition.connectors.origins,
        queue: composition.connectors.runQueue,
        arm: () => this.#alarm.schedule({ ...harness.wake(), active: true }),
      });
      this.#runControl = runControl;
      this.#relay = new RelayRuntime({
        harness,
        providers: composition.providers,
        get timeZone() {
          return profile().timeZone;
        },
        profile: startingProfile("relay", profileOrDefault(this.env.MIPI_PROFILE)),
        profiles,
        armAlarm: () => this.#alarm.schedule({ ...harness.wake(), active: true }),
        onSubmitted: (conversationId, text) => this.#nameConversation(conversationId, text),
        report: reportError,
        diag: this.#diag,
      });
      // Each source's first look, before the alarm is set: its wake is in the first write, and nothing of it is in
      // flight once opening is over (the memory pass).
      for (const prepare of prepares) await prepare();
      if (checkAlarm) {
        const now = Date.now();
        const wake = earliestWake(harness.wake(), this.#wakeSources.wake());
        // The alarm handler gets the first chance to identify an ordinary alarm delivery.
        if (suspectLostAlarm(alarmBeforeStart, wake, now)) this.#pendingAlarmLost = now;
      }
      // Armed before `resume()` runs anything, as for any call that can start work.
      await this.#alarm.schedule(harness.wake());
      // Continue work a lost instance left, and make due sleeps runnable.
      harness.resume();
      // Answers and sends a lost instance left; not awaited, so opening never waits on Telegram.
      void answers
        .start()
        .catch((error) => reportError("Starting the answer settlement failed", error));
      void telegram
        .start()
        .catch((error) => reportError("Starting the Telegram door failed", error));
      // A Stop a lost instance left halfway, or whose queue a pause held (MIPI-71).
      void runControl.resume().catch((error) => reportError("Finishing a Stop failed", error));
      // Sockets that slept through a hibernation: their list may be old, and later commits are judged against this one.
      if (this.#connections().length > 0) this.ctx.waitUntil(workers.refresh());
      // Held reminders a restore left (cut short, or paused then): sent now, if MiPi isn't paused (COD-198).
      void replayHeld(harness, undefined, Date.now(), BACKGROUND_CONTEXT, () =>
        this.#alarm.schedule({ ...harness.wake(), active: true }),
      )
        .then((sent) => {
          if (sent > 0) console.log(JSON.stringify({ message: "Sent held reminders", sent }));
        })
        .catch((error) => reportError("Sending held reminders failed", error));
      // The browser meter's first look (MIPI-118 PR 3b): last, so a failure above never closes the harness under it,
      // and kept alive by `waitUntil` so it finishes even when the event that opened the object is done.
      if (lane.backends.all.length > 0) this.ctx.waitUntil(browserMeter.firstLook());
    } catch (error) {
      // A failed open leaves no source behind for the next one to register again.
      this.#wakeSources.close();
      this.#telegram = undefined;
      this.#answers = undefined;
      this.#webPush?.close();
      this.#webPush = undefined;
      this.#relay?.close();
      this.#relay = undefined;
      this.#runControl = undefined;
      this.#workers = undefined;
      this.#browser = undefined;
      await activity?.stop();
      await harness.close(BACKGROUND_CONTEXT);
      throw error;
    }
  }

  /** Optional configuration, read where the object meets its bindings: a secret may be absent at runtime. */
  #setting(name: string): string | undefined {
    const value: unknown = (this.env as unknown as Record<string, unknown>)[name];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  }

  /**
   * Called by the Worker's Telegram webhook with an update it authenticated and parsed. Resolves once the update is
   * stored; `unavailable` (maintenance, refused data, a failed commit) makes Telegram deliver it again later.
   */
  async telegramAdmit(update: TelegramInbound, host?: string): Promise<TelegramAdmission> {
    this.#flushPendingAlarmLost();
    await this.#reopenIfStaleExport();
    const telegram = this.#telegram;
    if (this.#state.kind !== "open" || telegram === undefined) {
      this.#diag.emit({
        level: "warn",
        source: "door:telegram",
        kind: "telegram.admit",
        outcome: "refused",
        summary: `A Telegram update waits: the agent is ${this.#state.kind}`,
        reqId: `tg:${update.updateId}`,
        detail: { state: this.#state.kind },
      });
      return { kind: "unavailable" };
    }
    await this.#noteHost(host);
    try {
      await telegram.admit(update);
      return { kind: "stored" };
    } catch (error) {
      reportError("Admitting a Telegram update failed", error, { updateId: update.updateId });
      this.#diag.emit({
        level: "error",
        source: "door:telegram",
        kind: "telegram.admit",
        outcome: "fault",
        summary: `Admitting a Telegram update failed: ${errorText(error)}`,
        reqId: `tg:${update.updateId}`,
      });
      return { kind: "unavailable" };
    }
  }

  /**
   * Called by the Worker's relay route with an authenticated message (M7). Admits it and waits a while for the answer;
   * `pending` means the client polls `relayResult`. Nothing here holds a queue while it waits.
   */
  async relayAdmit(key: string, text: string, host?: string): Promise<RelayResult> {
    return this.#relayCall("relay.admit", "Admitting a relay message failed", key, host, (relay) =>
      relay.admit(key, text),
    );
  }

  /** Where a relay key stands (M7). */
  async relayResult(key: string, host?: string): Promise<RelayResult> {
    return this.#relayCall("relay.poll", "Reading a relay result failed", key, host, (relay) =>
      relay.result(key),
    );
  }

  async #relayCall(
    kind: "relay.admit" | "relay.poll",
    failure: string,
    key: string,
    host: string | undefined,
    call: (relay: RelayRuntime) => Promise<RelayResult>,
  ): Promise<RelayResult> {
    this.#flushPendingAlarmLost();
    await this.#reopenIfStaleExport();
    const relay = this.#relay;
    if (this.#state.kind !== "open" || relay === undefined) {
      this.#diag.emit({
        level: "warn",
        source: "door:relay",
        kind,
        outcome: "refused",
        summary: `A relay call was refused: the agent is ${this.#state.kind}`,
        reqId: `relay:${key}`,
        detail: { state: this.#state.kind },
      });
      return { kind: "unavailable" };
    }
    await this.#noteHost(host);
    try {
      return await call(relay);
    } catch (error) {
      reportError(failure, error, { key });
      this.#diag.emit({
        level: "error",
        source: "door:relay",
        kind,
        outcome: "fault",
        summary: `${failure}: ${errorText(error)}`,
        reqId: `relay:${key}`,
      });
      return { kind: "unavailable" };
    }
  }

  /**
   * The Worker's `/api/push` routes (MIPI-134), for the owner only: Web Push's status and the subscribed devices
   * (never a key or an endpoint's path), adding and removing a device, and a test notification. Unavailable while the
   * agent isn't open.
   */
  async pushStatus(): Promise<PushOutcome<PushStatus>> {
    const push = await this.#openPush();
    return push === undefined ? PUSH_UNAVAILABLE : { ok: true, value: await push.status() };
  }

  async pushSubscribe(input: unknown): Promise<PushOutcome<SubscriptionView>> {
    const push = await this.#openPush();
    return push === undefined ? PUSH_UNAVAILABLE : push.subscribe(input);
  }

  async pushUnsubscribe(id: string): Promise<PushOutcome<null>> {
    const push = await this.#openPush();
    return push === undefined ? PUSH_UNAVAILABLE : push.unsubscribe(id);
  }

  async pushTest(id: string | undefined): Promise<PushOutcome<{ readonly devices: number }>> {
    const push = await this.#openPush();
    return push === undefined ? PUSH_UNAVAILABLE : push.test(id);
  }

  async #openPush(): Promise<WebPushRuntime | undefined> {
    this.#flushPendingAlarmLost();
    await this.#reopenIfStaleExport();
    return this.#state.kind === "open" ? this.#webPush : undefined;
  }

  async readChatImage(id: number, entryId: number, messageIndex: number, partIndex: number) {
    await this.#reopenIfStaleExport();
    if (this.#state.kind !== "open") return null;
    return this.#harness.commit(async (tx) => {
      const visible = await listVisible(tx, OWNER_ALL_SCOPE, { recordsOnly: true });
      const conversation = visible.find((c) => c.id === id);
      if (!conversation) return;
      // A scoped scan follows inherited entries only up to the fork point.
      const page = await tx.scanEntries(
        {
          conversationId: conversation.id,
          minEntryId: entryId as EntryId,
          maxEntryId: entryId as EntryId,
        },
        1,
      );
      const message = page.items[0]?.model?.[messageIndex];
      if (
        !message ||
        (message.role !== "user" && message.role !== "toolResult") ||
        typeof message.content === "string"
      )
        return;
      const part = message.content[partIndex];
      if (part?.type !== "image" || part.data.length > MAX_IMAGE) return;
      const bytes = fromBase64(part.data);
      if (!bytes) return;
      try {
        const { mimeType } = raster(bytes, 1568);
        if (mimeType === part.mimeType) return { mimeType, bytes };
      } catch {
        return;
      }
    }, BACKGROUND_CONTEXT);
  }

  /**
   * Called by the Worker for an owner's `/api/*` request that no core route takes (MIPI-140): dispatches it to the
   * active extension whose prefix it is under (`routes.ts`). The Worker has already checked the sign-in, the
   * same-origin rule for mutations and the body size; dispatch checks them again, and caps the reply.
   */
  async handleExtensionRoute(input: ExtensionRouteInput): Promise<ExtensionRouteReply> {
    this.#flushPendingAlarmLost();
    await this.#reopenIfStaleExport();
    const composition = this.#composition;
    if (this.#state.kind !== "open" || composition === undefined) {
      return errorReply(
        503,
        this.#state.kind === "maintenance" ? "Maintenance in progress" : "Unavailable",
        [["Retry-After", "60"]],
      );
    }
    // Only a signed-in request names MiPi's own address: a public read (MIPI-148) came from anyone.
    if (input.public !== true) {
      await this.#noteHost(new URL(input.url).hostname, new URL(input.url).origin);
    }
    try {
      const harness = this.#harness;
      return await composition.routes.dispatch(input, {
        harness,
        diag: this.#diag,
        armAlarm: () => this.#alarm.schedule({ ...harness.wake(), active: true }),
      });
    } catch (error) {
      // Dispatch catches a handler's throw; this is a failure reading its reply. Its text stays in the log.
      reportError("An extension route failed", error, { method: input.method });
      this.#diag.emit({
        level: "error",
        source: "do",
        kind: "route.fault",
        outcome: "fault",
        summary: `An extension route failed: ${errorText(error)}`,
        detail: { method: input.method, path: new URL(input.url).pathname },
      });
      return errorReply(503, "Unavailable");
    }
  }

  /**
   * Records a hostname this agent was reached on, for `web_fetch` to refuse (`AgentSettings.ownHosts`). Writes only
   * for a host not seen before; a failure is reported and never fails the request that brought it.
   */
  async #noteHost(host: string | undefined, webOrigin?: string): Promise<void> {
    if (host === undefined || this.#state.kind !== "open") return;
    try {
      const settings = await this.#harness.snapshot(AgentSettings, BACKGROUND_CONTEXT);
      // Writes only when something is new: most requests come from a host and origin already kept.
      if (
        withOwnHost(settings?.ownHosts, host) === undefined &&
        (webOrigin === undefined || withOwnOrigin(settings?.ownOrigin, webOrigin) === undefined)
      ) {
        return;
      }
      await this.#harness.commit(async (tx) => {
        const settings = await tx.doc(AgentSettings);
        const hosts = withOwnHost(settings.ownHosts, host);
        if (hosts !== undefined) settings.ownHosts = hosts;
        const origin =
          webOrigin === undefined ? undefined : withOwnOrigin(settings.ownOrigin, webOrigin);
        if (origin !== undefined) settings.ownOrigin = origin;
      }, BACKGROUND_CONTEXT);
    } catch (error) {
      reportError("Recording this agent's hostname failed", error, { host });
    }
  }

  override async fetch(request: Request): Promise<Response> {
    this.#flushPendingAlarmLost();
    await this.#reopenIfStaleExport();
    if (this.#state.kind !== "open") return this.#refusal();
    const path = new URL(request.url).pathname;
    // A gateway's request (MIPI-153), which its edge forwarded before any sign-in: the gateway authenticates it.
    const gateway = this.#composition?.gateways.ownerOf(path);
    if (gateway !== undefined) {
      const runtime = this.#gateways?.get(gateway);
      if (runtime === undefined)
        return json({ error: "Unavailable" }, 503, { "Retry-After": "60" });
      return runtime.fetch(request);
    }
    // A replaced gateway's path, which its edge still forwards: never a session.
    if (this.#composition?.gateways.claims(path) === true) return json({ error: "Not found" }, 404);
    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    }
    const session = request.headers.get(SESSION_HEADER) ?? undefined;
    if (session !== undefined && !isSessionId(session)) {
      return json({ error: "Invalid session" }, 400);
    }
    await this.#noteHost(new URL(request.url).hostname, new URL(request.url).origin);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // From here on, ending the session finds this socket. Then sign-in is asked once more, so a session that ended while
    // the chat was opening gets nothing.
    if (session !== undefined) this.#unconfirmed.add(server);
    this.ctx.acceptWebSocket(
      server,
      session === undefined ? [WEB_SOCKET_TAG] : [WEB_SOCKET_TAG, sessionTag(session)],
    );
    setConnectionState(server, { username: this.#ownerProfile.ownerName });
    if (session !== undefined) {
      const verdict = await this.#sessions.check(session);
      // Maintenance that began meanwhile didn't see this chat. One that ended already keeps its own code.
      if (this.#state.kind !== "open" && isOpenSocket(server)) {
        this.#endSocket(server, 1012, "Unavailable");
      }
      // Closed already, which the client is told once it has the socket.
      if (verdict !== "live" || !isOpenSocket(server)) {
        return new Response(null, { status: 101, webSocket: client });
      }
      this.#unconfirmed.delete(server);
    }
    try {
      await this.#connect(server);
      this.#diag.emit({
        level: "debug",
        source: "door:web",
        kind: "ws.connect",
        outcome: "ok",
        summary: "A web socket connected",
        detail: { sockets: this.#connections().length },
      });
    } catch (error) {
      reportError("Session WebSocket connection failed", error);
      this.#diag.emit({
        level: "error",
        source: "door:web",
        kind: "ws.connect",
        outcome: "fault",
        summary: `A web socket failed to set up: ${errorText(error)}`,
      });
      try {
        server.close(1011, "Session setup failed");
      } catch {
        // The accepted socket may already have closed while setup was running.
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Whether a sign-in session still counts, asked of the object that keeps them. This build has none yet, so a chat that
   * names a session is refused; the unlock token and Cloudflare Access name none.
   */
  async sessionLive(_session: string): Promise<boolean> {
    return false;
  }

  /** Sign-in's call when sessions ended, whatever ended them: closes their chats, in every state of the agent. */
  async endSessions(sessions: readonly string[]): Promise<void> {
    for (const session of sessions) {
      this.#sessions.forget(session);
      this.#endChats(session, "ended");
    }
  }

  #endChats(session: string, verdict: "ended" | "unknown"): void {
    for (const socket of this.ctx.getWebSockets(sessionTag(session))) {
      // A gateway picks its sockets' own tags, and could pick one that looks like a session's.
      if (socketOwner(this.ctx.getTags(socket)).kind !== "web") continue;
      // 1012 when sign-in couldn't say: the client connects again, which asks again.
      if (verdict === "ended") this.#endSocket(socket, SIGNED_OUT, "Signed out");
      else this.#endSocket(socket, 1012, "Sign-in unavailable");
      // `webSocketClose` does this too, but it comes only once the client has answered the close.
      this.#setTyping(socket, false);
      this.ctx.waitUntil(this.#stopView(socket));
    }
    this.#tabClosed();
  }

  /** Closes a chat's socket for good: marked first, so nothing depends on the close. */
  #endSocket(socket: WebSocket, code: number, reason: string): void {
    setConnectionState(socket, {
      ...(connectionState(socket) ?? { username: "Guest" }),
      ended: true,
    });
    try {
      socket.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /**
   * M1 spike: facts about this account's Durable Objects that decide the rollback plan. Point-in-time recovery
   * bookmarks are the cheap rollback path; without them the SQL/JSON export is the only one (plan §3.5).
   */
  async spikeProbe(): Promise<{
    readonly pitrBookmark: { readonly ok: boolean; readonly detail: string };
  }> {
    this.#flushPendingAlarmLost();
    try {
      const bookmark = await this.ctx.storage.getCurrentBookmark();
      return {
        pitrBookmark: { ok: true, detail: `got a bookmark (${bookmark.length} characters)` },
      };
    } catch (error) {
      return {
        pitrBookmark: { ok: false, detail: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  override async alarm(): Promise<void> {
    this.#pendingAlarmLost = undefined;
    if (this.#state.kind === "maintenance") {
      // Paused, and no alarm writes while an export reads: the run that started maintenance ends it.
      return;
    }
    if (this.#state.kind !== "open") {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const harness = this.#harness;
    // Armed before `resume()` can start work, as on open.
    await this.#alarm.schedule({ ...harness.wake(), active: true });
    await runAlarmConsumers(
      [
        // Continue work a lost instance left, and make due sleeps runnable.
        ["Pi Durable resume", () => harness.resume()],
        // Then each wake source, in registration order.
        ...this.#wakeSources.consumers(),
      ],
      reportError,
      // Alarms are at-least-once, and `onWake` repeats no unchanged wake: an early or spurious alarm would otherwise
      // leave the heartbeat armed with nothing to do. `wake()` already counts the work `resume()` made runnable. Not
      // while maintenance runs: the export or restore that started it owns the alarm until it ends.
      async () => {
        if (this.#state.kind === "open") await this.#alarm.schedule(harness.wake());
      },
      this.#diag,
    );
  }

  override async webSocketMessage(socket: WebSocket, message: WSMessage): Promise<void> {
    this.#flushPendingAlarmLost();
    const owner = socketOwner(this.ctx.getTags(socket));
    if (owner.kind === "gateway") {
      return this.#onGatewaySocket(owner.owner, socket, (runtime) =>
        runtime.message(socket, message),
      );
    }
    if (owner.kind === "unknown") {
      // A socket from before sockets were tagged: the client reconnects and gets a tagged one.
      socket.close(1012, "Reconnect");
      return;
    }
    if (this.#state.kind !== "open") {
      // A socket that outlived a restart into maintenance or refusal: tell the client to come back later.
      socket.close(1012, "Unavailable");
      return;
    }
    try {
      await this.#connectionOperations.run(socket, async () => {
        // Closing only asks the client to go: one that doesn't can still send. Looked at before the question, so that it
        // can't make the agent ask, and after it, since the session may end meanwhile.
        if (!isOpenSocket(socket)) return;
        const session = sessionOf(this.ctx.getTags(socket));
        if (session !== undefined && (await this.#sessions.check(session)) !== "live") return;
        if (!isOpenSocket(socket)) return;
        await this.#processMessage(socket, message);
      });
    } catch (error) {
      reportError("Session WebSocket message failed", error);
    }
  }

  async #processMessage(socket: WebSocket, message: WSMessage): Promise<void> {
    if (typeof message !== "string") {
      this.#send(socket, {
        type: "error",
        error: { code: "invalid_message", message: "Binary messages are not supported" },
      });
      socket.close(1002, "Binary protocol frame");
      return;
    }

    if (message.length > MAX_IMAGE_FRAME_CHARACTERS) {
      this.#send(socket, {
        type: "error",
        error: { code: "frame_too_large", message: "Command frame exceeds the size limit" },
      });
      socket.close(1009, "Command frame too large");
      return;
    }

    let command: ClientCommand;
    try {
      command = parseClientCommand(message);
    } catch (error) {
      if (!(error instanceof InvalidClientCommand)) throw error;
      if (error instanceof InvalidAttachments) {
        this.#send(socket, {
          type: "command.result",
          command: "prompt.submit",
          requestId: error.requestId,
          ok: false,
          error: { code: "command_failed", message: error.message },
        });
        return;
      }
      if (error instanceof OversizedFrame) {
        this.#send(socket, {
          type: "error",
          error: { code: "frame_too_large", message: "Command frame exceeds the size limit" },
        });
        socket.close(1009, "Command frame too large");
        return;
      }
      this.#send(socket, {
        type: "error",
        error: { code: "invalid_command", message: error.message },
      });
      socket.close(1002, "Invalid command frame");
      return;
    }

    try {
      await this.#handleCommand(socket, command);
    } catch (error) {
      reportError("Session command failed", error, { command: command.type });
      this.#diag.emit({
        // The owner sees it in the command's reply: most are refusals (an archived bot, a model not served).
        level: "warn",
        source: "door:web",
        kind: "ws.command_failed",
        outcome: "fault",
        summary: `${command.type} failed: ${errorText(error)}`,
        ...(command.type === "presence.typing" || command.type === "presence.visible"
          ? {}
          : { reqId: command.requestId }),
        detail: { command: command.type },
      });
      if (command.type === "presence.typing" || command.type === "presence.visible") return;
      this.#send(socket, {
        type: "command.result",
        command: command.type,
        requestId: command.requestId,
        ok: false,
        error: {
          code: "command_failed",
          message: error instanceof Error ? error.message : "Command failed",
        },
      });
    }
  }

  override async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    this.#flushPendingAlarmLost();
    const owner = socketOwner(this.ctx.getTags(socket));
    if (owner.kind === "gateway") {
      try {
        await this.#onGatewaySocket(owner.owner, socket, (runtime) =>
          runtime.closed(socket, code, reason),
        );
      } finally {
        reciprocateClose(socket, code, reason);
      }
      return;
    }
    if (owner.kind === "unknown") {
      reciprocateClose(socket, code, reason);
      return;
    }
    try {
      await this.#connectionOperations.run(socket, async () => {
        this.#setTyping(socket, false);
        await this.#stopView(socket);
      });
    } catch (error) {
      reportError("Session WebSocket close failed", error);
    } finally {
      reciprocateClose(socket, code, reason);
    }
    this.#tabClosed();
  }

  override async webSocketError(socket: WebSocket, error: unknown): Promise<void> {
    this.#flushPendingAlarmLost();
    const owner = socketOwner(this.ctx.getTags(socket));
    if (owner.kind === "gateway") {
      return this.#onGatewaySocket(owner.owner, socket, (runtime) =>
        runtime.closed(socket, 1006, errorText(error)),
      );
    }
    if (owner.kind === "unknown") return;
    try {
      await this.#connectionOperations.run(socket, async () => {
        reportError("Session WebSocket failed", error);
        this.#setTyping(socket, false);
        await this.#stopView(socket);
      });
    } catch (handlerError) {
      reportError("Session WebSocket error cleanup failed", handlerError);
    }
    this.#tabClosed();
  }

  /** The tabs still open stop being sent the plan of a chat that only the closed one showed (MIPI-174). */
  #tabClosed(): void {
    if (this.#connections().length === 0) return;
    const plans = this.#workers?.opened();
    if (plans !== undefined) this.ctx.waitUntil(plans);
  }

  async #connect(server: WebSocket): Promise<void> {
    // The web door opens the bot its binding names: MiPi, until the owner picks another (COD-197).
    const bound = await this.#harness.commit(
      (tx) =>
        boundConversation(
          tx,
          "web",
          startingProfile("web", profileOrDefault(this.env.MIPI_PROFILE)),
          this.#composition!.profiles,
        ),
      BACKGROUND_CONTEXT,
    );
    // The session ended meanwhile (MDIST-8).
    if (!isOpenSocket(server)) return;
    await this.#sendSessionSnapshot(server);
    this.#send(server, {
      type: "approvals.list",
      approvals: (this.#approvals?.list ?? []).map(wireApprovalSummary),
    });
    this.#send(server, { type: "bot.marks", marks: await readBotMarks(this.#harness) });
    // Counted as open already, so its first list has the chat's plan. What this read finds goes to the other tabs; this
    // one gets it once, here.
    this.#opening.set(server, bound);
    this.#connecting.add(server);
    let work: WorkState | undefined;
    try {
      work = await this.#workers?.refresh();
    } finally {
      this.#connecting.delete(server);
    }
    this.#send(server, workFrame(work ?? { workers: [], plans: [] }));
    await this.#watchConversation(server, bound, { plansSent: true });
  }

  async #handleCommand(socket: WebSocket, command: ClientCommand): Promise<void> {
    switch (command.type) {
      case "presence.typing":
        if (connectionState(socket)?.conversationId === command.conversationId) {
          this.#setTyping(socket, command.typing);
        }
        return;
      case "presence.visible": {
        // Whether this tab is on screen (MIPI-134): a hidden one doesn't count as the owner watching.
        const state = connectionState(socket);
        if (state === null) return;
        const { visible: _, ...rest } = state;
        setConnectionState(socket, command.visible ? rest : { ...rest, visible: false });
        return;
      }
      case "conversation.open":
        await this.#requireConversation(command.conversationId as ConversationId);
        await this.#watchConversation(socket, command.conversationId as ConversationId, {
          from: command.from as EntryId | undefined,
        });
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      case "conversation.entries": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const page = await this.#harness.commit(
          (tx) =>
            projectedPage(
              tx,
              {
                conversationId: conversation.id,
                ...(command.minEntryId === undefined
                  ? {}
                  : { minEntryId: command.minEntryId as EntryId }),
                ...(command.maxEntryId === undefined
                  ? {}
                  : { maxEntryId: command.maxEntryId as EntryId }),
                order: command.order,
              },
              command.limit,
              undefined,
              display,
            ),
          BACKGROUND_CONTEXT,
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
          page: { items: page.items, ...(page.next === undefined ? {} : { next: page.next }) },
        });
        return;
      }
      case "history.search": {
        // The owner's own search (MIPI-132): read from the transcripts, with no model and no subagent. Nothing is
        // tainted (the egress lock is for what a bot reads), and no turn is skipped: it isn't evidence for a model.
        const harness = this.#harness;
        const result = await searchConversations(
          { commit: (change, context) => harness.commit(change, context) },
          command.query,
          BACKGROUND_CONTEXT,
          {
            scope: command.includeArchived === true ? OWNER_ALL_SCOPE : OWNER_SCOPE,
            maxMatches: MAX_HISTORY_MATCHES,
            maxEntriesScanned: HISTORY_SEARCH_SCAN_LIMIT,
            asShown: true,
          },
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          search: {
            query: command.query,
            includeArchived: command.includeArchived === true,
            matches: result.matches,
            moreMatches: result.moreMatches,
            scanLimitHit: result.scanLimitHit,
          },
        });
        return;
      }
      case "bot.create": {
        const profile = command.profile;
        // A purpose bot runs on a profile the pickers offer: never MiPi's `main`, nor the relay's old `pidu`.
        if (!isProfileName(profile) || !PICKABLE_PROFILES.includes(profile)) {
          throw new Error(
            `${profile} can't be a bot's profile: pick one of ${PICKABLE_PROFILES.join(", ")}`,
          );
        }
        const conversationId = await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(ConversationCommandReceipts, command.requestId, null);
          const existing = doc.receipt;
          if (existing !== undefined) {
            if (existing.command !== command.type || existing.name !== command.name) {
              throw new Error(`Request ${command.requestId} was already used for another command`);
            }
            return existing.conversationId;
          }
          const id = await createBot(
            tx,
            {
              kind: "bot",
              name: command.name,
              purpose: command.purpose,
              profile,
              createdBy: "owner",
            },
            this.#composition!.profiles,
          );
          // Its look in the web door goes in the same commit (MIPI-225): no bot without the look the owner picked.
          if (command.look !== undefined) await setBotMark(tx, id, command.look);
          doc.receipt = { command: command.type, conversationId: id, name: command.name };
          return id;
        }, BACKGROUND_CONTEXT);
        // The look first, so no tab draws the new bot with its default one for a moment.
        if (command.look !== undefined) {
          this.#broadcast({ type: "bot.marks", marks: await readBotMarks(this.#harness) });
        }
        await this.#watchConversation(socket, conversationId);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId,
        });
        return;
      }
      case "chat.create": {
        const conversationId = await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(ConversationCommandReceipts, command.requestId, null);
          const existing = doc.receipt;
          if (existing !== undefined) {
            if (existing.command !== command.type || existing.name !== command.name) {
              throw new Error(`Request ${command.requestId} was already used for another command`);
            }
            const archived = await archivedRefusal(tx, existing.conversationId);
            if (archived !== undefined) throw new Error(archived);
            return existing.conversationId;
          }
          const id = await createSideChat(
            tx,
            command.name,
            profileOrDefault(this.env.MIPI_PROFILE),
            this.#composition!.profiles,
          );
          doc.receipt = { command: command.type, conversationId: id, name: command.name };
          return id;
        }, BACKGROUND_CONTEXT);
        await this.#watchConversation(socket, conversationId);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId,
        });
        return;
      }
      case "bot.bind": {
        const conversationId = command.conversationId as ConversationId;
        await this.#harness.commit(
          (tx) =>
            bindBotDoor(
              tx,
              this.#composition!.connectors.rebindableKeys,
              command.channel,
              conversationId,
            ),
          BACKGROUND_CONTEXT,
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId,
        });
        return;
      }
      case "bot.rename": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        await this.#harness.commit(
          (tx) => renameBot(tx, conversation.id, command.name),
          BACKGROUND_CONTEXT,
        );
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }
      case "bot.archive": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        // One commit: the bot and its cobots (or a cobot alone) archived and indexed, so from here no door reaches them, nothing lists
        // them and their schedules hold. Then what they were doing is stopped (`Conversation.abort()`).
        const archived = await this.#harness.commit(
          (tx) => archiveBot(tx, conversation.id, Date.now()),
          BACKGROUND_CONTEXT,
        );
        await abortArchived(this.#harness, archived, BACKGROUND_CONTEXT);
        await this.#leaveArchived(archived);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }
      case "bot.restore": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const firstLine = await this.#earlierChatFirstLine(conversation);
        const { restored, conversations } = await this.#harness.commit(
          (tx) => restoreBot(tx, conversation.id, this.#composition!.profiles, firstLine),
          BACKGROUND_CONTEXT,
        );
        // Live again: its views stop being read-only, so a later archive moves them to MiPi as any.
        this.#clearReadOnly(restored);
        // Held reminders go out marked late; while paused they stay held for the next start (`replayHeld`).
        await replayHeld(this.#harness, conversations, Date.now(), BACKGROUND_CONTEXT, () =>
          this.#alarm.schedule({ ...this.#harness.wake(), active: true }),
        );
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }
      case "bot.mark": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const changed = await this.#harness.commit(
          (tx) => setBotMark(tx, conversation.id, command.look),
          BACKGROUND_CONTEXT,
        );
        // Every tab, so the owner's other devices redraw the mark at once; a reset of no look tells nobody.
        if (changed) {
          this.#broadcast({ type: "bot.marks", marks: await readBotMarks(this.#harness) });
        }
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }
      case "conversation.fork": {
        const parentConversationId = command.conversationId as ConversationId;
        const entryId = command.entryId as EntryId;
        const conversationId = await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(ConversationCommandReceipts, command.requestId, null);
          const existing = doc.receipt;
          if (existing !== undefined) {
            if (
              existing.command !== command.type ||
              existing.parentConversationId !== parentConversationId ||
              existing.entryId !== entryId
            ) {
              throw new Error(`Request ${command.requestId} was already used for another command`);
            }
            return existing.conversationId;
          }
          const fork = await tx.forkConversation(parentConversationId, entryId, {
            ownership: { kind: "ownerless" },
          });
          // A fork is a chat of its own, never a second copy of its bot (the meta forks with it), nor on MiPi's
          // `main`, whose tools are MiPi's alone. Its tools are set again either way: the fork copied the parent's,
          // and a purpose bot's or a cobot's Vault and bot tools aren't a plain chat's (MIPI-136 review).
          const forkMeta = await tx.doc(ConversationMeta, fork.id);
          clearBotFields(forkMeta);
          await setProfile(
            tx,
            fork.id,
            forkMeta.profile === MAIN_PROFILE ? DEFAULT_PROFILE : profileOf(forkMeta),
            this.#composition!.profiles,
          );
          doc.receipt = {
            command: command.type,
            conversationId: fork.id,
            parentConversationId,
            entryId,
          };
          return fork.id;
        }, BACKGROUND_CONTEXT);
        await this.#watchConversation(socket, conversationId);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId,
        });
        return;
      }
      case "prompt.placement": {
        const record = await this.#harness.commit(async (tx) => {
          const id = command.conversationId as ConversationId;
          if (
            !(await listVisible(tx, OWNER_ALL_SCOPE, { recordsOnly: true })).some(
              (c) => c.id === id,
            )
          )
            return;
          return tx.submissionByRequest(id, webRequest(command.originalRequestId));
        }, BACKGROUND_CONTEXT);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: command.conversationId,
          submissionId: record?.id,
          placement: placementOf(record),
        });
        return;
      }
      case "prompt.submit": {
        this.#setTyping(socket, false);
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const requestId = webRequest(command.requestId);
        // A retry of an input already admitted is answered with that input, and admits nothing.
        const [admitted, archived] = await this.#harness.commit(
          async (tx) =>
            [
              await tx.submissionByRequest(conversation.id, requestId),
              await archivedRefusal(tx, conversation.id),
            ] as const,
          BACKGROUND_CONTEXT,
        );
        if (admitted !== undefined) {
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: true,
            conversationId: conversation.id,
            submissionId: admitted.id,
            ...(command.images
              ? {
                  placement: placementOf(admitted),
                }
              : {}),
          });
          return;
        }
        // An archived conversation never runs (COD-198), and is read-only when opened (COD-201): restore it first.
        if (archived !== undefined) throw new Error(archived);
        // Paused (`MIPI_PAUSED`, M9): a new message is refused with a clear reason, nothing admitted. A retry of one
        // admitted before still gets its answer above.
        if (await isPausedNow(this.#harness)) {
          throw new Error(PAUSED_REPLY);
        }
        const prepare = async () => {
          if (!command.images) return;
          if (this.env.MIPI_ENV !== "staging") throw new Error("Image uploads are disabled.");
          const ref = (await this.#harness.snapshot(AgentDoc, conversation.id, BACKGROUND_CONTEXT))
            ?.model;
          const model = ref && this.#models.getModel(ref.provider, ref.modelId);
          if (!model?.input.includes("image"))
            throw new Error("This model can't read images. Switch models first.");
          return { model, parts: await this.#images.fit(command.images, fitLimits(model)) };
        };
        const prepared = await prepare();
        // Arm before admitting work: `onWake` runs after the commit, so an instance that dies in between is
        // still woken. An early alarm is harmless; a missing one strands the turn.
        await this.#alarm.schedule({ ...this.#harness.wake(), active: true });

        const text = stampInput(
          this.#ownerProfile.ownerName,
          command.content,
          this.#ownerProfile.timeZone,
        );
        const submission = await this.#runControl!.exclusive(conversation.id, () =>
          this.#harness.commit(async (tx) => {
            const existing = await tx.submissionByRequest(conversation.id, requestId);
            if (existing) return existing;
            const refused = await archivedRefusal(tx, conversation.id);
            if (refused !== undefined) throw new Error(refused);
            if (prepared) {
              if (
                !(await listVisible(tx, OWNER_ALL_SCOPE, { recordsOnly: true })).some(
                  (c) => c.id === conversation.id,
                )
              )
                throw new Error("Conversation unavailable.");
              const ref = (await tx.doc(AgentDoc, conversation.id)).model;
              if (!ref || this.#models.getModel(ref.provider, ref.modelId) !== prepared.model)
                throw new Error("Model changed. Please resend.");
              await this.#composition!.toolImages.checkActive(
                tx,
                conversation.id,
                imageBytes(prepared.parts),
              );
            }
            const id = await admitChecked(conversation, tx, {
              type: "input",
              content: prepared ? [{ type: "text", text }, ...prepared.parts] : text,
              requestId,
              // A tab that didn't know yet that a run had begun names no mode: read soon, as every other owner message.
              whenBusy: command.mode ?? "steer",
            });
            return { id };
          }, BACKGROUND_CONTEXT),
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
          submissionId: submission.id,
          ...(prepared
            ? {
                placement: await this.#harness.commit(
                  async (tx) =>
                    placementOf(await tx.submissionByRequest(conversation.id, requestId)),
                  BACKGROUND_CONTEXT,
                ),
              }
            : {}),
        });
        await this.#nameConversation(conversation.id, command.content);
        return;
      }
      case "conversation.stop": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const withdrawn = await this.#runControl!.stop(conversation, command.requestId);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
          withdrawn,
        });
        return;
      }
      case "worker.stop": {
        const worker = await this.#requireConversation(command.conversationId as ConversationId);
        const withdrawn = await this.#runControl!.stopWorker(
          worker,
          command.parentId,
          command.requestId,
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: worker.id,
          withdrawn,
        });
        return;
      }
      case "queued.steer": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const submissionId = await this.#runControl!.steer(
          conversation,
          command.submissionId,
          webRequest(command.requestId),
          (text) => stampInput(this.#ownerProfile.ownerName, text, this.#ownerProfile.timeZone),
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
          submissionId,
        });
        return;
      }
      case "usage.read": {
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          usage: await this.#readUsage(),
        });
        return;
      }
      case "usage.caps.update": {
        const { dailyRunCap, dailySpendCap } = command;
        await this.#updateDailyCaps({
          ...(dailyRunCap === undefined ? {} : { dailyRunCap }),
          ...(dailySpendCap === undefined ? {} : { dailySpendCap }),
        });
        // Saved by now: a readout that fails must not read as a refusal. The page asks for one itself then.
        const usage = await this.#readUsage().catch((error) => {
          reportError("Reading the usage after a cap change failed", error);
          return undefined;
        });
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          ...(usage === undefined ? {} : { usage }),
        });
        return;
      }
      case "options.list": {
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          options: await this.#options(),
        });
        return;
      }
      case "settings.update": {
        await this.#settingsUpdates.run("defaults", async () => {
          const { defaultModel, defaultThinkingLevel, compaction } = command;
          if (defaultModel != null) {
            await this.#modelList.require(defaultModel);
            this.#requireModel(defaultModel);
          }
          // Back to the lane's model: it must still be there (a provider setting may have turned it off).
          if (defaultModel === null) this.#requireModel(this.#composition!.fallbackModel);
          let zoneChanged = false;
          const committed = await this.#harness.commit(async (tx): Promise<AgentDefaults> => {
            const settings = await tx.doc(AgentSettings);
            if (command.ownerProfile !== undefined) {
              renameOwner(
                settings,
                ownerName(settings.ownerName ?? this.env.MIPI_OWNER),
                command.ownerProfile.ownerName,
              );
              zoneChanged = ownerTimeZone(settings.timeZone) !== command.ownerProfile.timeZone;
              if (zoneChanged) {
                await refreshCapClock(tx, command.ownerProfile.timeZone);
              }
              settings.timeZone = command.ownerProfile.timeZone;
            }
            if (defaultModel === null) delete settings.defaultModel;
            else if (defaultModel !== undefined) settings.defaultModel = { ...defaultModel };
            if (defaultThinkingLevel === null) delete settings.defaultThinkingLevel;
            else if (defaultThinkingLevel !== undefined)
              settings.defaultThinkingLevel = defaultThinkingLevel;
            if (compaction === null) delete settings.compaction;
            else if (compaction !== undefined) settings.compaction = { ...compaction };
            return {
              ownerName: settings.ownerName,
              pastOwnerNames:
                settings.pastOwnerNames === undefined ? undefined : [...settings.pastOwnerNames],
              timeZone: settings.timeZone,
              defaultModel:
                settings.defaultModel === undefined ? undefined : { ...settings.defaultModel },
              defaultThinkingLevel: settings.defaultThinkingLevel,
              compaction:
                settings.compaction === undefined ? undefined : { ...settings.compaction },
            };
          }, BACKGROUND_CONTEXT);
          this.#modelDefaults = committed;
          if (command.ownerProfile !== undefined) {
            for (const connection of this.#connections()) {
              const state = connectionState(connection);
              if (state !== undefined)
                setConnectionState(connection, {
                  ...state,
                  username: command.ownerProfile.ownerName,
                });
            }
            // The wake already counts what `refreshCapClock` woke, so an idle agent gets no heartbeat.
            if (zoneChanged) await this.#alarm.schedule(this.#harness.wake());
          }
          const options = await this.#options(committed);
          this.#broadcast({ type: "options.updated", options });
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: true,
            options,
          });
        });
        return;
      }
      case "provider.save":
      case "provider.delete":
      case "model.save":
      case "model.delete": {
        await this.#settingsUpdates.run("defaults", async () => {
          const runtime = this.#providers!;
          const fallback = this.#composition!.fallbackModel;
          await this.#exclusive(async () => {
            // Pure: the next config, and the provider whose Vault key must go with this change. It runs on a
            // snapshot before the commit and again inside it, so it must not write anything (raw Vault SQL included).
            const plan = (
              settings: Readonly<AgentDefaults & { ownHosts?: readonly string[] }>,
              stored: unknown,
              report: (error: unknown) => void,
            ): { readonly next: ProviderConfig; readonly removeKey?: string } => {
              const ownHosts = settings.ownHosts ?? [];
              const current = withChosenLists(
                storedProviderConfig(stored, ownHosts, report),
                runtime.defaultOn(),
                [settings.defaultModel ?? fallback],
              );
              const context: ConfigContext = {
                ownHosts,
                protectedRefs:
                  settings.defaultModel === undefined
                    ? [{ ref: fallback, name: "the lane's default model" }]
                    : [{ ref: settings.defaultModel, name: "the agent's default model" }],
                defaultOn: runtime.defaultOn(),
              };
              switch (command.type) {
                case "provider.save": {
                  const prior = current.providers.find(({ id }) => id === command.provider.id);
                  if (
                    command.expectedProvider !== undefined &&
                    !sameProviderSettings(prior ?? null, command.expectedProvider)
                  )
                    throw new Error(PROVIDER_SETTINGS_CHANGED);
                  const next = withChosenLists(
                    saveProvider(current, command.provider, context),
                    context.defaultOn,
                    [settings.defaultModel ?? fallback],
                  );
                  // A key saved for one endpoint never follows the same ID to another: a custom provider's, or a
                  // built-in one's override (MIPI-93). A default-on built-in with no setting yet (OpenCode Go on a
                  // fresh install) calls its shipped endpoint and may already hold a key for it.
                  if (command.provider.kind === "builtin") {
                    const priorBaseUrl = prior?.kind === "builtin" ? prior.baseUrl : undefined;
                    // A removed provider's tombstone has no endpoint: its key went with the deletion, and a key
                    // saved since (the add form saves it before the provider) is for the endpoint now saved.
                    const hadEndpoint =
                      (prior?.kind === "builtin" && prior.removed !== true) ||
                      (prior === undefined && context.defaultOn.has(command.provider.id));
                    return hadEndpoint && priorBaseUrl !== command.provider.baseUrl
                      ? { next, removeKey: command.provider.id }
                      : { next };
                  }
                  return prior?.kind !== "custom" || prior.baseUrl !== command.provider.baseUrl
                    ? { next, removeKey: command.provider.id }
                    : { next };
                }
                case "provider.delete": {
                  const next = deleteProvider(current, command.providerId, context);
                  // Deleting any provider takes its Vault key too (MIPI-93), OpenCode Go's included: it stays
                  // removed until added again, with a key.
                  return { next, removeKey: command.providerId };
                }
                case "model.save":
                  return { next: saveModel(current, command.model, context) };
                case "model.delete":
                  return {
                    next: deleteModel(
                      current,
                      { provider: command.provider, modelId: command.modelId },
                      context,
                    ),
                  };
                default: {
                  const _: never = command;
                  throw new Error("Unknown provider command");
                }
              }
            };
            if (command.type === "provider.save") {
              // A changed endpoint clears the old key before the commit: if the commit then fails, the owner
              // re-enters a key, but the stored config can never point the old key at the new endpoint. The Vault
              // write stays outside the Pi Durable commit, which can't roll it back. #exclusive keeps both reads
              // and the commit in step with Vault key saves.
              const before = plan(
                (await this.#harness.snapshot(AgentSettings, BACKGROUND_CONTEXT)) ?? {},
                await this.#harness.snapshot(ProviderConfigDoc, BACKGROUND_CONTEXT),
                () => {},
              );
              const missing = await this.#missingProviderKey(command.provider, runtime.defaultOn());
              if (missing !== undefined) throw new Error(missing);
              if (before.removeKey !== undefined) this.#removeProviderKey(before.removeKey);
            }
            const { next: config, removeKey } = await this.#harness.commit(async (tx) => {
              const settings = await tx.doc(AgentSettings);
              const doc = await tx.doc(ProviderConfigDoc);
              const planned = plan(settings, doc, (error) =>
                reportError("A stored provider setting was left out", error),
              );
              const stored = storedForm(planned.next);
              doc.providers = stored.providers;
              doc.models = stored.models;
              return planned;
            }, BACKGROUND_CONTEXT);
            // A deleted provider's key goes once the deletion is committed (for a save it is already gone).
            if (removeKey !== undefined) this.#removeProviderKey(removeKey);
            this.#applyProviderConfig(config);
          });
          const options = await this.#options();
          this.#broadcast({ type: "options.updated", options });
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: true,
            options,
          });
        });
        return;
      }
      case "conversation.configure": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        if (command.profile != null && !isProfileName(command.profile)) {
          throw new Error(
            `${command.profile} is not a profile: pick one of ${PICKABLE_PROFILES.join(", ")}`,
          );
        }
        // Checked before the commit: a model outside the live list ∩ catalog is refused.
        const selected =
          command.model == null ? undefined : await this.#modelList.require(command.model);
        const profile = command.profile;
        await this.#harness.commit(async (tx) => {
          // Read-only while archived (COD-201): nothing about it changes until it is restored.
          const archived = await archivedRefusal(tx, conversation.id);
          if (archived !== undefined) throw new Error(archived);
          if (command.personality !== undefined) {
            // MIPI-147: the owner's choice for MiPi or a purpose bot only. A cobot copies its bot's when it's made,
            // and a side chat or fork has no bot voice of its own to set.
            const meta = await tx.doc(ConversationMeta, conversation.id);
            if (meta.kind !== "main" && meta.kind !== "bot") {
              throw new Error("Only MiPi and purpose bots have a personality to change");
            }
            if (command.personality === null || isDefaultPersonality(command.personality))
              delete meta.personality;
            else meta.personality = command.personality;
          }
          if (command.model !== undefined || command.thinkingLevel !== undefined) {
            const defaults = await tx.doc(AgentSettings);
            const current = await tx.doc(AgentDoc, conversation.id);
            const fallback = defaults.defaultModel ?? this.#composition!.fallbackModel;
            const model =
              selected === undefined
                ? command.model === null
                  ? fallback
                  : (current.model ?? fallback)
                : { provider: selected.provider, modelId: selected.id };
            const level =
              command.thinkingLevel === null
                ? (defaults.defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL)
                : command.thinkingLevel;
            await configureModel(tx, conversation.id, this.#requireModel(model), level);
          }
          if (command.compaction !== undefined) {
            await configure(tx, conversation.id, {
              compaction:
                command.compaction === null
                  ? null
                  : conversationCompaction(
                      command.compaction,
                      (await tx.doc(AgentDoc, conversation.id)).model,
                    ),
            });
          }
          if (profile === null) {
            const meta = await tx.doc(ConversationMeta, conversation.id);
            // Every conversation but MiPi falls back to the lane's default profile: a cobot's own was picked by its bot,
            // and a side chat's is everyday tools, without the vault's (MIPI-136).
            const fallback =
              meta.kind === "main" ? MAIN_PROFILE : profileOrDefault(this.env.MIPI_PROFILE);
            await setProfile(tx, conversation.id, fallback, this.#composition!.profiles);
          } else if (profile !== undefined && isProfileName(profile)) {
            await setProfile(tx, conversation.id, profile, this.#composition!.profiles);
          }
          // After the profile (MIPI-153): a group is checked against the profile the bot will run on.
          if (command.toolGroups !== undefined) {
            await switchToolGroups(
              tx,
              conversation.id,
              command.toolGroups,
              this.#composition!.profiles,
            );
          }
        }, BACKGROUND_CONTEXT);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }
      case "diag.subscribe": {
        // The health first: it awaits storage. Then, with nothing awaited between them, the socket is marked, the log
        // read and the result sent. An event emitted while the health was read is in the result; any later one is a
        // `diag.event` sent after it. Marked before the await, an event could arrive ahead of the result and be lost.
        const health = await this.#diagHealth();
        const state = connectionState(socket);
        if (state !== null) setConnectionState(socket, { ...state, diag: true });
        const events = this.#diag.read({
          ...(command.after === undefined ? {} : { after: command.after }),
          limit: command.limit ?? DEFAULT_DIAG_TAIL,
        });
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          diag: { events, health },
        });
        return;
      }
      case "diag.unsubscribe": {
        const state = connectionState(socket);
        if (state?.diag === true) {
          const { diag: _, ...rest } = state;
          setConnectionState(socket, rest);
        }
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      }
      case "approval.decide": {
        const conversationId = await this.#exclusive(async () => {
          const approvals = this.#approvals;
          if (approvals === undefined) {
            throw new Error("That approval was already answered or has ended.");
          }
          const answer = await answerFromWeb({
            approvals,
            harness: this.#harness,
            graph: () => this.#activity.value,
            archived: archivedRefusal,
            arm: () => this.#alarm.schedule({ ...this.#harness.wake(), active: true }),
            releaseTakeover: async () => {
              await this.#composition?.connectors.browsers.releaseTakeover();
            },
            approvalId: command.approvalId,
            decision: command.decision,
            ...(command.note === undefined ? {} : { note: command.note }),
            ...(command.choice === undefined ? {} : { choice: command.choice }),
            now: Date.now(),
            context: BACKGROUND_CONTEXT,
          });
          switch (answer.kind) {
            case "answered":
              return answer.conversationId;
            case "refused":
              throw new Error(answer.reason);
            default: {
              const _: never = answer;
              throw new Error("Unknown answer");
            }
          }
        });
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId,
        });
        return;
      }
      default: {
        const _: never = command;
        throw new Error("Unknown client command");
      }
    }
  }

  async #requireConversation(id: ConversationId): Promise<Conversation> {
    const conversation = await this.#harness.conversation(id, BACKGROUND_CONTEXT);
    if (conversation === undefined) throw new Error(`Conversation ${id} does not exist`);
    return conversation;
  }

  /**
   * A new socket's snapshot. When the holds changed since the other open sockets were sent theirs (time passed a
   * reset, say), every socket gets it, so what they were sent stays one thing (`SessionHoldsTracker`).
   */
  async #sendSessionSnapshot(socket: WebSocket): Promise<void> {
    const session = await this.#sessionFrame();
    const alone = this.#connections().every((open) => open === socket);
    const event: ServerEvent = { type: "session.snapshot", session };
    if (this.#sentHolds.connected(session.holds, alone) === "all") this.#broadcast(event);
    else this.#send(socket, event);
  }

  async #broadcastSessionSnapshot(): Promise<void> {
    const session = await this.#sessionFrame();
    this.#sentHolds.sent(session.holds);
    this.#broadcast({ type: "session.snapshot", session });
  }

  /** After a spend or limit commit: a snapshot for every socket only when what holds MiPi changed. */
  async #broadcastHoldsChange(harness: Harness): Promise<void> {
    if (this.#harness !== harness || this.#state.kind !== "open") return;
    const holds = await harness.commit((tx) => readHolds(tx, Date.now()), BACKGROUND_CONTEXT);
    if (this.#harness !== harness || this.#state.kind !== "open") return;
    if (!this.#sentHolds.changed(holds)) return;
    await this.#broadcastSessionSnapshot();
  }

  /** The whole session for a snapshot, holds included: those read no usage and ask no provider. */
  async #sessionFrame(): Promise<SessionSnapshot> {
    const conversations = await this.#sessionSnapshot();
    const holds = await this.#harness.commit((tx) => readHolds(tx, Date.now()), BACKGROUND_CONTEXT);
    return {
      conversations,
      activity: this.#activity.value,
      capabilities: this.#capabilities(),
      ...(holds === undefined ? {} : { holds }),
    };
  }

  /**
   * What the agent advertises beyond chat (COD-246): core's capabilities, the web door's (MIPI-39) and the active
   * extensions'. Every snapshot carries the whole set, so a door decides which panels to show from one frame.
   */
  #capabilities(): readonly string[] {
    return capabilityList([
      ...CORE_CAPABILITIES.filter((c) => c !== "chat.images" || this.env.MIPI_ENV === "staging"),
      ...WEB_DOOR_CAPABILITIES,
      ...(this.#webPush?.enabledNow() === true ? [WEB_PUSH_CAPABILITY] : []),
      ...(this.#composition?.extensions.capabilities ?? []),
    ]);
  }

  #sessionSnapshot(): Promise<readonly ConversationSummary[]> {
    return this.#harness.commit(async (tx) => {
      const conversations: ConversationSummary[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        for (const record of page.items) {
          const latestEntryId = await tx.latestEntryId(record.id);
          // Subagents carry the owning conversation from the Pi record and have no bot meta.
          if (record.owner !== undefined) {
            conversations.push(conversationSummary(record, undefined, latestEntryId));
            continue;
          }
          const meta = await tx.doc(ConversationMeta, record.id);
          conversations.push(
            conversationSummary(record, { ...meta, profile: profileOf(meta) }, latestEntryId),
          );
        }
        cursor = page.next;
      } while (cursor !== undefined);
      return conversations;
    }, BACKGROUND_CONTEXT);
  }

  /**
   * Why `setting` can't be saved: it turns on a built-in provider that is off by default and has no key to answer
   * with, neither in the Vault nor in the lane's bindings (MIPI-91). Undefined when it can. A default-on provider
   * (OpenCode Go) and custom endpoints (some need no key) aren't held back, nor is anything while the Vault is locked,
   * since a stored key can't be read then. Runs under `#exclusive`, in step with Vault key saves.
   */
  async #missingProviderKey(
    setting: ProviderSetting,
    defaultOn: ReadonlySet<string>,
  ): Promise<string | undefined> {
    if (setting.kind !== "builtin" || !setting.enabled || defaultOn.has(setting.id))
      return undefined;
    const vault = this.#composition?.vault;
    if (vault instanceof Vault) {
      if (vault.lock.state === "locked") return undefined;
      if ((await vault.providerKey(setting.id)) !== undefined) return undefined;
    }
    // A moved endpoint never answers with the lane's binding (it belongs to the vendor's shipped endpoint).
    if (
      setting.baseUrl === undefined &&
      (await builtinHasBinding(setting.id, (name) => this.#setting(name)))
    )
      return undefined;
    const name = builtinProviderChoices().find(({ id }) => id === setting.id)?.name ?? setting.id;
    return `${name} has no API key: save its key before turning it on`;
  }

  #removeProviderKey(id: string): void {
    const vault = this.#composition?.vault;
    if (vault instanceof Vault) vault.removeProviderKey(id);
    this.#forgetProviderReads(id);
  }

  /** After a provider's key changes: its live model list and usage figures are read again with the new key. */
  #forgetProviderReads(id: string): void {
    this.#modelList.invalidate(id);
    this.#providerUsage.invalidate(id);
    this.#providerStatus.delete(id);
  }

  /**
   * What Settings shows of a provider's connection (MIPI-93): `no_key` for one of pi-ai's with no key, else what the
   * last live list, connection test or discovery found, else `unchecked`.
   */
  #connection(id: string, authSource: "vault" | "env" | "none"): ProviderConnectionStatus {
    const builtin = builtinProviderChoices().some((choice) => choice.id === id);
    if (builtin && authSource === "none") return { state: "no_key" };
    return this.#providerStatus.get(id) ?? { state: "unchecked" };
  }

  /** Applies provider settings to the agent's models (hot reload): conversations and compaction use them at once. */
  #applyProviderConfig(config: ProviderConfig): void {
    this.#providers!.apply(config);
    this.#providerConfig = config;
  }

  #requireModel({ provider, modelId }: ModelRef) {
    const model = this.#models.getModel(provider, modelId);
    if (model === undefined)
      throw new Error(provider + "/" + modelId + " is not in the agent catalog.");
    return model;
  }

  /** What the web pickers offer. A failed live model list leaves the model picker empty, with the reason. */
  async #options(committed?: Readonly<AgentDefaults>): Promise<ModelOptions> {
    let models: ModelOptions["models"] = [];
    let modelsError: string | undefined;
    let live: ReadonlySet<string> = new Set();
    try {
      const listed = await this.#modelList.models();
      models = listed.models;
      live = listed.live;
      // A provider whose live list can't be read is left out; the others stay pickable.
      if (listed.failed.length > 0) {
        reportError("Reading a model list failed", new Error(listed.failed.join("; ")));
        modelsError = listed.failed.join("; ");
      }
    } catch (error) {
      reportError("Reading the model list failed", error);
      modelsError = errorText(error);
    }
    const composition = this.#composition!;
    const table = composition.profiles;
    const profiles = PICKABLE_PROFILES.map((id) => {
      const label = table.label(id);
      return { id, name: table.description(id), ...(label === undefined ? {} : { label }) };
    });
    const tools = [...composition.extensions.tools.values()].map(
      ({ name, description, label }) => ({
        id: name,
        name: description,
        ...(label === undefined ? {} : { label }),
      }),
    );
    const defaults = committed ?? this.#modelDefaults;
    const defaultModel = defaults.defaultModel ?? composition.fallbackModel;
    const model = this.#models.getModel(defaultModel.provider, defaultModel.modelId);
    const effort = defaults.defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL;
    // What Settings shows of each provider beside its key (MIPI-91): the endpoint it calls, and whether it is on by
    // default (so deleting its setting is a reset, not a removal).
    const builtins = builtinProviderChoices();
    const endpoints = new Map<string, string>();
    for (const { id, baseUrl } of builtins) if (baseUrl !== undefined) endpoints.set(id, baseUrl);
    for (const setting of this.#providerConfig.providers)
      if (setting.baseUrl !== undefined) endpoints.set(setting.id, setting.baseUrl);
    const defaultOn = this.#providers?.defaultOn() ?? new Set<string>();
    const builtinIds = new Set(builtins.map(({ id }) => id));
    const authChoice = async (choice: { id: string; name: string }) => {
      const { id } = choice;
      const baseUrl = endpoints.get(id);
      const shippedEnvKey =
        builtinIds.has(id) && (await builtinHasBinding(id, (name) => this.#setting(name)));
      const facts = {
        id,
        name: choice.name,
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(defaultOn.has(id) ? { defaultOn: true as const } : {}),
        ...(shippedEnvKey ? { shippedEnvKey: true as const } : {}),
        ...(live.has(id) ? { liveModelsChecked: true as const } : {}),
      };
      if (this.#models.getProvider(id) !== undefined) {
        const source = (await this.#models.getAuth(id))?.source;
        const authSource =
          source === "vault"
            ? ("vault" as const)
            : source === undefined
              ? ("none" as const)
              : ("env" as const);
        return { ...facts, authSource, connection: this.#connection(id, authSource) };
      }
      const key = await composition.vault?.providerKey(id);
      // Off with a moved endpoint: the lane's binding wouldn't answer there, so it doesn't count (MIPI-93).
      const moved = this.#providerConfig.providers.some(
        (setting) =>
          setting.id === id && setting.kind === "builtin" && setting.baseUrl !== undefined,
      );
      const authSource =
        key !== undefined
          ? ("vault" as const)
          : !moved && shippedEnvKey
            ? ("env" as const)
            : ("none" as const);
      return { ...facts, authSource, connection: this.#connection(id, authSource) };
    };
    const providers = await Promise.all(this.#modelList.providers().map(authChoice));
    const active = new Map(providers.map((provider) => [provider.id, provider]));
    const builtinProviders = await Promise.all(
      builtins.map((choice) => active.get(choice.id) ?? authChoice(choice)),
    );
    const disabledCustomProviders = await Promise.all(
      this.#providerConfig.providers.flatMap((setting) =>
        setting.kind === "custom" && !setting.enabled
          ? [authChoice({ id: setting.id, name: setting.name })]
          : [],
      ),
    );
    return {
      ownerProfile: this.#ownerProfile,
      models,
      profiles,
      providers,
      tools,
      defaultModel,
      defaultThinkingLevel: model === undefined ? effort : clampThinkingLevel(model, effort),
      compaction: compactionDefaults(
        compactionSettings(this.#models.getModels(), defaults.compaction),
        defaultModel,
      ),
      builtinProviders,
      disabledCustomProviders,
      providerConfig: this.#providerConfig,
      ...(modelsError === undefined ? {} : { modelsError }),
    };
  }

  /**
   * Titles a conversation from its first message, then, for a long one, asks its model for a better title. The model
   * call runs after the reply to the client and never fails the submit.
   */
  async #nameConversation(conversationId: ConversationId, text: string): Promise<void> {
    const provisional = await this.#harness.commit(
      (tx) => nameFromFirstMessage(tx, conversationId, text),
      BACKGROUND_CONTEXT,
    );
    await this.#broadcastSessionSnapshot();
    if (provisional === undefined) return;
    void writeTitle(this.#harness, this.#models, conversationId, text, provisional, (error) =>
      reportError("Writing a conversation title failed", error, { conversationId }),
    ).then(async (changed) => {
      if (changed && this.#state.kind === "open") await this.#broadcastSessionSnapshot();
    });
  }

  async #watchConversation(
    socket: WebSocket,
    conversationId: ConversationId,
    options: {
      readonly restoreTyping?: boolean;
      readonly from?: EntryId;
      /** The caller sends the plans itself. */
      readonly plansSent?: boolean;
    } = {},
  ): Promise<void> {
    this.#opening.set(socket, conversationId);
    try {
      await this.#openView(socket, conversationId, options);
    } finally {
      this.#opening.delete(socket);
    }
  }

  async #openView(
    socket: WebSocket,
    conversationId: ConversationId,
    {
      restoreTyping = false,
      from,
      plansSent = false,
    }: { restoreTyping?: boolean; from?: EntryId; plansSent?: boolean },
  ): Promise<void> {
    this.#setTyping(socket, false);
    await this.#stopView(socket);
    const previous = connectionState(socket);
    const username = previous?.username ?? "Guest";
    const diag = {
      ...(previous?.diag === true ? { diag: true as const } : {}),
      ...(previous?.visible === false ? { visible: false as const } : {}),
    };
    setConnectionState(socket, { username, ...diag });
    const conversation = await this.#requireConversation(conversationId);
    // Opened while archived: read-only, and it stays here through archive changes until it is restored (COD-201).
    const readOnly = archivedIn(
      (await this.#harness.snapshot(Bots, BACKGROUND_CONTEXT)) ?? {},
      conversationId,
    );
    // A window over the transcript and the conversation's built-in documents: the run, the streamed answer, tool
    // progress, the queue, the agent, and usage. The client pages older entries with `conversation.entries`.
    const view = await conversation.watch(BACKGROUND_CONTEXT, { min: 2, max: 3, from });
    // The session ended meanwhile (MDIST-8): its views were stopped already, so this one would go on for nobody.
    if (connectionState(socket)?.ended === true) {
      await view.stop();
      return;
    }
    this.#views.set(socket, view);
    setConnectionState(socket, {
      username,
      conversationId,
      ...(restoreTyping ? { typing: true } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...diag,
    });
    if (restoreTyping) this.#typingConnections.add(socket);
    this.#send(socket, { type: "conversation.view", conversationId, view: display(view.value) });
    // Its plan (MIPI-174) isn't in the view: it goes to every tab with the bots' work, if it has one.
    const plans = plansSent ? undefined : this.#workers?.opened();
    if (plans !== undefined) this.ctx.waitUntil(plans);
    view.start(async (call) => {
      if (this.#views.get(socket) !== view || call.kind !== "value") return;
      this.#send(socket, {
        type: "conversation.ops",
        conversationId,
        ops: displayOps(call.ops, call.value),
      });
    });
    void view.closed.finally(() => {
      if (this.#views.get(socket) === view) this.#views.delete(socket);
    });
    this.#broadcastTyping(conversationId);
  }

  /** Drops the read-only mark of every socket watching one of `restored`. */
  #clearReadOnly(restored: readonly ConversationId[]): void {
    const live = new Set<number>(restored);
    for (const socket of this.#connections()) {
      const state = connectionState(socket);
      if (state?.readOnly !== true || state.conversationId === undefined) continue;
      if (!live.has(state.conversationId)) continue;
      const { readOnly: _, ...rest } = state;
      setConnectionState(socket, rest);
    }
  }

  /**
   * An untitled chat from before bots' first line, to name it when it is restored (COD-201): its first message's
   * text, after the stamp. Undefined for anything else, and for a chat with a title or no message.
   */
  async #earlierChatFirstLine(conversation: Conversation): Promise<string | undefined> {
    const meta = await this.#harness.snapshot(
      ConversationMeta,
      conversation.id,
      BACKGROUND_CONTEXT,
    );
    if (meta === undefined || meta.kind !== undefined || meta.title !== undefined) return undefined;
    const page = await this.#harness.commit(
      (tx) =>
        projectedPage(
          tx,
          { conversationId: conversation.id, order: "ascending" },
          20,
          undefined,
          display,
        ),
      BACKGROUND_CONTEXT,
    );
    for (const entry of page.items) {
      const message = entry.model?.[0];
      if (message?.role !== "user") continue;
      const text =
        typeof message.content === "string"
          ? message.content
          : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      return firstLineOf(text);
    }
    return undefined;
  }

  /** Moves every socket watching an archived conversation to where the web door is bound now (MiPi). */
  async #leaveArchived(
    archived: readonly ConversationId[],
    harness = this.#harness,
  ): Promise<void> {
    const gone = new Set<number>(archived);
    const watching = this.#connections().filter((socket) => {
      const state = connectionState(socket);
      // A read-only view was opened on an archived conversation on purpose: it stays.
      return (
        state?.conversationId !== undefined &&
        state.readOnly !== true &&
        gone.has(state.conversationId)
      );
    });
    if (watching.length === 0) return;
    const bound = await harness.commit(
      (tx) =>
        boundConversation(
          tx,
          "web",
          startingProfile("web", profileOrDefault(this.env.MIPI_PROFILE)),
          this.#composition!.profiles,
        ),
      BACKGROUND_CONTEXT,
    );
    for (const socket of watching) {
      if (this.#harness !== harness || this.#state.kind !== "open") return;
      const state = connectionState(socket);
      if (
        state?.conversationId !== undefined &&
        state.readOnly !== true &&
        gone.has(state.conversationId)
      ) {
        await this.#watchConversation(socket, bound);
      }
    }
  }

  async #stopView(socket: WebSocket): Promise<void> {
    const view = this.#views.get(socket);
    if (view === undefined) return;
    this.#views.delete(socket);
    await view.stop();
  }

  async #restoreViews(): Promise<void> {
    for (const socket of this.#connections()) {
      const attachment = connectionState(socket);
      if (attachment?.conversationId !== undefined) {
        const conversationId = attachment.conversationId as ConversationId;
        await this.#watchConversation(socket, conversationId, {
          restoreTyping: attachment.typing === true,
          plansSent: true,
        });
      }
    }
    // Sockets that outlived the last agent may still show its list: said again, also when there is nothing to show, and
    // once, so not by the read itself.
    const sockets = this.#connections();
    if (sockets.length === 0) return;
    for (const socket of sockets) this.#connecting.add(socket);
    let work: WorkState | undefined;
    try {
      work = await this.#workers?.refresh();
    } finally {
      for (const socket of sockets) this.#connecting.delete(socket);
    }
    if (work !== undefined) this.#broadcast(workFrame(work));
  }

  /** The conversations the web door's tabs show. */
  #openConversations(): ReadonlySet<number> {
    return new Set(
      this.#connections().flatMap(
        (socket) => this.#opening.get(socket) ?? connectionState(socket)?.conversationId ?? [],
      ),
    );
  }

  /** The web door's open sockets: never a gateway's (MIPI-153), which carry their own tags. */
  #connections(): WebSocket[] {
    return this.ctx
      .getWebSockets(WEB_SOCKET_TAG)
      .filter((socket) => isOpenSocket(socket) && !this.#unconfirmed.has(socket));
  }

  /**
   * Whether the owner is looking at MiPi now: some open tab is on screen (MIPI-134). A hidden tab, or none, means
   * approvals are told elsewhere and a web reminder's answer is alerted by Web Push.
   */
  #watched(): boolean {
    return this.#connections().some((socket) => connectionState(socket)?.visible !== false);
  }

  /** One new diagnostic event to the sockets that subscribed. */
  #broadcastDiag(event: DiagEvent): void {
    const subscribed = this.#connections().filter(
      (socket) => connectionState(socket)?.diag === true,
    );
    if (subscribed.length === 0) return;
    const message = JSON.stringify({ type: "diag.event", event } satisfies ServerEvent);
    for (const socket of subscribed) this.#sendMessage(socket, message);
  }

  #broadcast(event: ServerEvent, except?: ReadonlySet<WebSocket>): void {
    const message = JSON.stringify(event);
    for (const socket of this.#connections()) {
      if (except?.has(socket) !== true) this.#sendMessage(socket, message);
    }
  }

  #send(socket: WebSocket, event: ServerEvent): void {
    const encoded = JSON.stringify(event);
    if (encoded.length > 8 * 1024 * 1024) {
      socket.close(1009, "Event exceeds the size limit");
      return;
    }
    this.#sendMessage(socket, encoded);
  }

  /** The one way out to a chat's socket. */
  #sendMessage(socket: WebSocket, message: string): void {
    if (!isOpenSocket(socket) || this.#unconfirmed.has(socket)) return;
    const session = sessionOf(this.ctx.getTags(socket));
    if (session === undefined) return this.#write(socket, message);
    const asking = this.#sessions.deliver(session, () => this.#write(socket, message));
    if (asking !== undefined) this.ctx.waitUntil(asking);
  }

  #write(socket: WebSocket, message: string): void {
    // An update that waited may find the socket gone.
    if (!isOpenSocket(socket)) return;
    try {
      socket.send(message);
    } catch {
      try {
        socket.close(1011, "Unexpected send error");
      } catch {
        // The socket may already have closed after the ready-state check.
      }
    }
  }

  #setTyping(socket: WebSocket, typing: boolean): void {
    const state = connectionState(socket);
    if (state === null || state.conversationId === undefined) return;
    const conversationId = state.conversationId;
    const changed = typing
      ? !this.#typingConnections.has(socket)
      : this.#typingConnections.delete(socket);
    if (typing) this.#typingConnections.add(socket);
    if (socket.readyState === WebSocket.READY_STATE_OPEN) {
      setConnectionState(socket, {
        username: state.username,
        conversationId,
        ...(typing ? { typing: true } : {}),
        ...(state.readOnly === true ? { readOnly: true } : {}),
        ...(state.diag === true ? { diag: true } : {}),
        ...(state.visible === false ? { visible: false } : {}),
      });
    }
    if (changed) this.#broadcastTyping(conversationId as ConversationId);
  }

  #broadcastTyping(conversationId: ConversationId): void {
    const connections = this.#connections().filter(
      (connection) => connectionState(connection)?.conversationId === conversationId,
    );
    const typers = connections.filter((connection) => this.#typingConnections.has(connection));
    for (const receiver of connections) {
      const usernames = [
        ...new Set(
          typers
            .filter((connection) => connection !== receiver)
            .map((connection) => connectionState(connection)?.username)
            .filter((username): username is string => username !== undefined),
        ),
      ].sort((left, right) => left.localeCompare(right));
      this.#send(receiver, { type: "presence.typing", conversationId, usernames });
    }
  }
}

function placementOf(
  record: { entry?: number; status: string } | undefined,
): number | "pending" | "terminal" {
  return record?.entry ?? (record?.status === "queued" ? "pending" : "terminal");
}
