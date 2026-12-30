import { isReservedName, MAX_USERNAME_CHARACTERS, normalizeUsername } from "./lib/identity.ts";
import { knownZone, zoneName } from "./lib/when.ts";
import { type Attachment, MAX_FILES, MAX_UPLOAD, decodedLength } from "./lib/chat-images.ts";
import {
  HTTP_METHODS,
  type HttpMethod,
  type LoginRequest,
  MAX_LOGIN_REQUEST_PATHS as MAX_READ_PATHS,
  type MissingSecretRequest,
  type SecretRequest,
} from "./lib/vault.ts";
import {
  type BotPersonality,
  isPersonalityPreset,
  MAX_PERSONALITY_NOTE_CHARACTERS,
  normalizePersonalityNote,
} from "./lib/personality.ts";
import { assertValidOp, MODEL_THINKING_LEVELS, type Op } from "./agent/pi/shared.ts";
import type { BrowserRequest } from "./lib/browser.ts";
import {
  isMessageSender,
  type MessageOrigin,
  messageOrigin,
  type MessageSender,
  originText,
} from "./lib/message-origin.ts";
import type {
  BlockedReason,
  CompactionPolicy,
  ModelRef,
  ModelThinkingLevel,
  ConversationView,
  Cursor,
  EntryRecord,
  InboxState,
  TaskGraph,
  TaskGraphNode,
  TaskGraphState,
} from "./agent/pi/shared.ts";

/**
 * The wire contract's Pi pieces (COD-246): what the web client needs of Pi Durable, pi-ai and chord to read views,
 * transcripts and the task graph. `src/client/` imports them from here, never from `src/agent/` (lint-enforced), so
 * the client depends on the protocol alone. Browser-safe values and types only (`src/agent/pi/shared.ts`).
 */
export {
  applyImmutable,
  BACKGROUND_CONTEXT,
  CompactionEntry,
  ConversationTranscript,
  MODEL_THINKING_LEVELS,
  ResetEntry,
  ToolResultEntry,
} from "./agent/pi/shared.ts";
export type {
  AgentState,
  AssistantMessage,
  BlockedReason,
  CompactionPolicy,
  CompactionReason,
  ConversationView,
  Cursor,
  EntryRecord,
  InboxState,
  JsonValue,
  LiveState,
  Message,
  ModelRef,
  ModelThinkingLevel,
  NestedToolCalls,
  Op,
  Page,
  RunFailure,
  TaskGraph,
  TaskGraphNode,
  TaskGraphState,
  ToolDiagnostic,
  TranscriptItem,
  TranscriptView,
  UsageState,
} from "./agent/pi/shared.ts";

// Bot personalities (MIPI-147): one source for core and the web client.
export {
  type BotPersonality,
  isDefaultPersonality,
  MAX_PERSONALITY_NOTE_CHARACTERS,
  normalizePersonalityNote,
  PERSONALITY_PRESET_INFO,
  PERSONALITY_PRESETS,
  type PersonalityPreset,
} from "./lib/personality.ts";

export const ROOT_CONVERSATION_ID = 1;
export const MAX_PROMPT_CHARACTERS = 100_000;
/** A bot's name and purpose, as `bot.create` and `bot.rename` take them (COD-197). */
export const MAX_BOT_NAME_CHARACTERS = 40;
export const MAX_BOT_PURPOSE_CHARACTERS = 2_000;
export const MAX_REQUEST_ID_CHARACTERS = 256;
/** The owner's note on an approval (COD-173), as `approval.decide` takes it. */
export const MAX_APPROVAL_NOTE_CHARACTERS = 500;
/** An approval's arguments, as JSON text, are cut to this many characters for the card. */
export const MAX_APPROVAL_ARGUMENTS_CHARACTERS = 2_000;
const MAX_APPROVAL_ID_CHARACTERS = 20;
/** Entries one `conversation.entries` command may ask for. */
export const MAX_ENTRY_PAGE = 100;
/** A `history.search` query, after trimming (MIPI-132). */
export const MAX_HISTORY_QUERY_CHARACTERS = 200;
/** The most matches one `history.search` answers with. */
export const MAX_HISTORY_MATCHES = 30;
// JSON may escape each prompt code unit as six characters.
export const MAX_CLIENT_FRAME_CHARACTERS =
  MAX_PROMPT_CHARACTERS * 6 + MAX_REQUEST_ID_CHARACTERS + 1024;
export const MAX_UPLOAD_BASE64_CHARACTERS = 4 * Math.floor((MAX_UPLOAD + 2 * MAX_FILES) / 3);
export const MAX_IMAGE_FRAME_CHARACTERS =
  MAX_CLIENT_FRAME_CHARACTERS + MAX_UPLOAD_BASE64_CHARACTERS + 4096;
const SCHEDULED_INSTRUCTION_PREFIX = "Scheduled instruction due now";
/** `Scheduled instruction due now: …`, or with the delivery's local time: `… due now (Sun, Nov 22, 2026, 12:40 CST): …`. */
const SCHEDULED_INSTRUCTION_HEAD = /^Scheduled instruction due now(?: \(([^)\n]*)\))?: /;
const RECURRENCE_NOTE_PREFIX = "\n\nThis instruction recurs.";
/** Starts a reminder's notes for the model (M6); the client shows only the instruction before them. */
const REMINDER_NOTES_PREFIX = "\n\n[Notes for this run]";

/**
 * The stamp every message starts with as the model sees it: `[speaker · local time]` on its own first line
 * (`stampInput` in `src/agent/stamp.ts`, which builds it with this). Here, in the wire contract, so the agent and the
 * web door read one format (COD-248).
 */
// pi-ledger L3: the time travels with each message, not in the system prompt.
export const formatStamp = (speaker: string, time: string): string => `[${speaker} · ${time}]\n`;

/**
 * A stamp at the very start of a message. The speaker holds no `]` (doors strip brackets from names) and the time must
 * look exactly like `localTime()`'s (`Sun, Nov 22, 2026, 12:40 CST`), so ordinary text that only starts with a bracket,
 * or a bracketed note before a stamp, is never taken for one. The last time counts, so a name may hold one itself.
 */
const STAMP =
  /^\[([^\]\n]+) · ((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2} [^\]\n]+)\]\n/;

export interface Stamp {
  /** Who sent it: the owner's name, `bot:<name>`, the relay's speaker. */
  readonly speaker: string;
  /** When it arrived, in the owner's local time, as the model read it. */
  readonly time: string;
}

/** A message's text without its stamp, and the stamp; a message without one comes back as it is. */
export function parseStamp(content: string): { readonly text: string; readonly stamp?: Stamp } {
  const match = STAMP.exec(content);
  if (match === null) return { text: content };
  return { text: content.slice(match[0].length), stamp: { speaker: match[1]!, time: match[2]! } };
}

/** Input submitted when a scheduled instruction is due. Self-contained; no system-prompt support needed. */
export function formatScheduledInstruction(
  scheduled: {
    readonly id: string;
    readonly instruction: string;
    readonly recurrence?: {
      readonly cadence: {
        readonly unit: "minute" | "hour" | "day" | "week" | "month";
        readonly interval: number;
      };
      readonly timezone: string;
    };
  },
  /** The delivery's local time (`localTime()`), so the model knows when it ran without a clock in the prompt. */
  deliveredAt?: string,
): string {
  const head =
    deliveredAt === undefined
      ? SCHEDULED_INSTRUCTION_PREFIX
      : `${SCHEDULED_INSTRUCTION_PREFIX} (${deliveredAt.replaceAll(/[()\n]/g, "")})`;
  const text = `${head}: ${scheduled.instruction}`;
  if (scheduled.recurrence === undefined) return text;
  const { interval, unit } = scheduled.recurrence.cadence;
  const cadence = `${interval} ${unit}${interval === 1 ? "" : "s"}`;
  return `${text}${RECURRENCE_NOTE_PREFIX} It repeats every ${cadence} in ${scheduled.recurrence.timezone}. After carrying it out, call schedule with this instruction and sourceScheduleId ${JSON.stringify(scheduled.id)}. Omit delaySeconds, at, and recurrence because the next UTC deadline and recurrence policy are derived from the source.`;
}

/**
 * A reminder's input (M6): the instruction as the legacy format shows it, plus, for a repeat, a note that the reminder
 * schedules its own next time, so the model never schedules it again. The client shows only the instruction.
 */
export function formatReminder(
  reminder: { readonly id: string; readonly instruction: string },
  deliveredAt: string,
  repeats?: string,
  recentSends: readonly { readonly at: string; readonly snippet: string }[] = [],
  /** COD-198: the local time it was due, for a reminder held while its bot was archived and sent on restore. */
  lateFrom?: string,
): string {
  const notes = [
    ...(lateFrom === undefined
      ? []
      : [
          `It was due ${lateFrom.replaceAll("\n", " ")}, while this bot was archived: it's late, so say so.`,
        ]),
    ...(repeats === undefined
      ? []
      : [`It repeats ${repeats}, on its own: don't schedule it again.`]),
    // M6: a check with nothing to report stays quiet; a reminder never does.
    "If this is a check and it finds nothing the owner needs to hear, answer exactly NO_SEND. A plain reminder always gets a message.",
    // MIPI-236: a job that worked is news too. MiPi says nothing under an answer whose changes worked (MIPI-241), so the
    // bot must. A "Changed:" line of its own copies what MiPi once wrote, and only confuses (MIPI-240).
    'If you changed anything outside this chat, say briefly what you did in plain words. Never write a "Changed:" line or a tool\'s name. Never answer NO_SEND after a change.',
    // COD-215: an unreadable source is news, not "nothing to report". A page that loads (HTTP 200) but holds no
    // content (a login wall, a JavaScript-only shell) leaves no tool error for `reconcileAnswers` to catch.
    "If you couldn't read or verify a source (fetch error, login wall, or blank/JavaScript-only page), say so instead of NO_SEND.",
    ...(recentSends.length === 0
      ? []
      : [
          "Messages scheduled runs sent lately (don't repeat them):",
          ...recentSends.map(({ at, snippet }) => `- ${at}: ${snippet}`),
        ]),
  ];
  return `${formatScheduledInstruction(reminder, deliveredAt)}${REMINDER_NOTES_PREFIX}\n${notes.join("\n")}`;
}

/** The instruction text of a scheduled delivery input, or `undefined` for ordinary input. */
export function parseScheduledInstruction(content: string): string | undefined {
  const head = SCHEDULED_INSTRUCTION_HEAD.exec(content);
  if (head === null) return undefined;
  const text = content.slice(head[0].length);
  const notes = [
    text.lastIndexOf(RECURRENCE_NOTE_PREFIX),
    text.indexOf(REMINDER_NOTES_PREFIX),
  ].filter((index) => index !== -1);
  return notes.length === 0 ? text : text.slice(0, Math.min(...notes));
}

/** Display text of queued user input content: a string or text/image parts. */
export function userInputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!isRecord(part)) return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (part.type === "image") return "[Image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * The entry that ends a Stop (MIPI-71): it lets the queue go on, and its edit gives the model back the text the Stop cut
 * off (MIPI-196). No model content of its own; a view shows it only with the system entries.
 */
export const QUEUE_RESUMED_KIND = "app.queue-resumed";

/**
 * The note a chat's model reads after the owner's Stop, so it leaves the stopped request alone (MIPI-196). A worker's
 * transcript also gets one when a Stop or Redirect cancels work it had started (MIPI-157): the model reads
 * it, so its next run leaves that work alone. The parent's gets one too when the owner stopped its work there (PR 4), so
 * it doesn't wait for the answer. A view shows it only with the system entries.
 */
export const WORK_CANCELLED_KIND = "app.work-cancelled";

/**
 * What a reminder's run changed (MIPI-236), for the web chat to show under its answer: `ChangeEntryData`
 * (`src/lib/change-line.ts`). It has no model content, so the model never reads it.
 */
export const RUN_CHANGES_KIND = "app.run-changes";

/**
 * The made-up tool call that ends a response cut short to read a new message (MIPI-157, `src/agent/pauses.ts`). No tool
 * has this name, no provider gets it, and no view shows it.
 */
export const PAUSE_CALL = "mipi_pause";

/**
 * Whether a call is that one, by its id (`cut-stream.ts`), which no provider gives a call. A model that calls the name by
 * itself made an ordinary mistake: an error to it, a round like any other, sent back as it was and shown.
 */
export const isPauseCall = (callId: string): boolean => callId.startsWith(`${PAUSE_CALL}_`);

/** A user input waiting in a conversation's inbox for the current turn to finish. */
export interface QueuedInput {
  readonly imageCount?: number;
  readonly submissionId: number;
  readonly mode: "steer" | "followUp";
  /** What the owner reads: without its stamp (COD-248), and another sender's without the tags meant for the model. */
  readonly text: string;
  /** The text as stored, without its stamp, where the owner reads something else. */
  readonly rawText?: string;
  readonly stamp?: Stamp;
  /** Who sent it, when it isn't the owner (MIPI-253). */
  readonly origin?: MessageOrigin;
  /**
   * The owner can take it back or send it now (MIPI-71): not kept through a Stop, so from the web. A hint for the view;
   * the agent checks the input's origin itself.
   */
  readonly withdrawable: boolean;
}

/** Queued user inputs of a conversation's `pi.inbox` document; passive writes are not user messages. */
export function queuedInputs(inbox: Readonly<InboxState> | undefined): QueuedInput[] {
  const items: QueuedInput[] = [];
  for (const item of inbox?.items ?? []) {
    if (item.mode === "write") continue;
    const parts = typeof item.content === "string" ? undefined : item.content;
    const imageCount = parts?.filter((p) => p.type === "image").length ?? 0;
    const { text, stamp } = parseStamp(
      userInputText(parts?.filter((p) => p.type === "text") ?? item.content),
    );
    const origin = messageOrigin({ data: item.entry?.data, speaker: stamp?.speaker, text });
    const shown = origin === undefined ? text : originText(origin);
    items.push({
      submissionId: item.id,
      ...(imageCount ? { imageCount } : {}),
      mode: item.mode,
      text: shown,
      ...(shown === text ? {} : { rawText: text }),
      ...(origin === undefined ? {} : { origin }),
      ...(stamp === undefined ? {} : { stamp }),
      withdrawable: item.onAbort !== "keep",
    });
  }
  return items;
}

export type ConnectionStatus = "connecting" | "connected" | "failed";

export interface ConversationSummary {
  readonly id: number;
  readonly parent?: {
    readonly conversationId: number;
    readonly at: number;
  };
  /** Set for conversations created by a tool call, such as a search subagent. */
  readonly owner?: {
    readonly conversationId: number;
  };
  /** From the first message; unset before it. */
  readonly title?: string;
  /** The tool profile the conversation runs with. */
  readonly profile?: string;
  // Bots (COD-197): unset on a chat from before bots, a fork and a helper (a subagent).
  /** `main` (MiPi), `bot` (a purpose bot), `cobot` (made by a bot) or `chat` (the owner's side chat, MIPI-136). */
  readonly kind?: BotKind;
  readonly name?: string;
  readonly purpose?: string;
  /** How the bot sounds (MIPI-147), when it isn't the default. Only on an agent with `bot.personality`. */
  readonly personality?: BotPersonality;
  /** MiPi's or a purpose bot's opt-in tool groups turned on (MIPI-153), sorted; unset when none. Never a cobot's own. */
  readonly toolGroups?: readonly string[];
  /** A cobot's bot. A side chat has none. */
  readonly bot?: number;
  /** When it was archived; an archived conversation isn't a live bot. */
  readonly archivedAt?: number;
  /** Its newest entry's id, for the unread dot; unset while it has none. */
  readonly latestEntryId?: number;
}

export type BotKind = "main" | "bot" | "cobot" | "chat";

/** The conversation the web door opens first: MiPi (COD-197), or before bots the root conversation, or the first. */
export const mainConversationId = (
  conversations: readonly ConversationSummary[],
): number | undefined =>
  (
    conversations.find(({ kind }) => kind === "main") ??
    conversations.find(({ id }) => id === ROOT_CONVERSATION_ID) ??
    conversations[0]
  )?.id;
const BOT_KINDS = new Set<string>(["main", "bot", "cobot", "chat"]);

/** A model or tool profile a conversation can switch to. */
export interface Choice {
  readonly id: string;
  readonly name: string;
  readonly label?: string;
}

export interface ModelChoice extends Choice {
  readonly provider: string;
  readonly api: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly reasoning: boolean;
  readonly supportedThinkingLevels: readonly ModelThinkingLevel[];
  readonly input: readonly ("text" | "image")[];
  /** `custom`: the owner inserted it (`model.save`); `builtin`: from pi-ai's catalog, maybe with an override. */
  readonly source: "builtin" | "custom";
}

/** The chat APIs a custom provider or model can speak: the ones pi-ai bundles and MiPi's Worker build carries. */
export const PROVIDER_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;
export type ProviderApi = (typeof PROVIDER_APIS)[number];

/**
 * One provider the owner configured (COD-270). Non-secret only: an API key never travels here (slice 3 keeps keys in
 * the vault). `builtin` turns one of pi-ai's providers on or off; `custom` adds an OpenAI-, Anthropic- or
 * Google-compatible endpoint.
 */
export type ProviderSetting =
  | {
      readonly kind: "builtin";
      readonly id: string;
      readonly enabled: boolean;
      /**
       * The catalog models the owner chose (MIPI-93): only these, and the owner's custom models, are offered. Absent
       * on a provider on by default (OpenCode Go): its whole live-narrowed catalog. A save that leaves it out keeps
       * the list saved before.
       */
      readonly chosenModels?: readonly string[];
      /** An endpoint in place of the one its catalog models share (https, no query). Changing it drops its key. */
      readonly baseUrl?: string;
      /** A provider on by default that the owner deleted: off, and back in the add list, until added again. */
      readonly removed?: true;
    }
  | {
      readonly kind: "custom";
      readonly id: string;
      readonly name: string;
      readonly baseUrl: string;
      readonly api: ProviderApi;
      /** Non-secret request headers. Authentication headers are refused. */
      readonly headers?: Readonly<Record<string, string>>;
      readonly enabled: boolean;
    };

export const PROVIDER_SETTINGS_CHANGED = "Provider settings changed. Reopen the editor.";

export function sameProviderSettings(
  left: ProviderSetting | null,
  right: ProviderSetting | null,
  ignoreChosenModels = false,
): boolean {
  if (left === null || right === null) return left === right;
  if (left.id !== right.id || left.enabled !== right.enabled || left.baseUrl !== right.baseUrl)
    return false;
  if (left.kind === "builtin" && right.kind === "builtin") {
    return (
      left.removed === right.removed &&
      (ignoreChosenModels ||
        JSON.stringify(left.chosenModels) === JSON.stringify(right.chosenModels))
    );
  }
  if (left.kind !== "custom" || right.kind !== "custom") return false;
  const headers = Object.entries(left.headers ?? {});
  return (
    left.name === right.name &&
    left.api === right.api &&
    headers.length === Object.keys(right.headers ?? {}).length &&
    headers.every(([name, value]) => right.headers?.[name] === value)
  );
}

/** Dollars per million tokens. */
export type ModelCostRates = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
};

export type ThinkingLevelMap = Readonly<Partial<Record<ModelThinkingLevel, string | null>>>;

/** A model the owner inserted, or an override of a catalog model's limits (COD-270). */
export type ModelSetting =
  | {
      readonly kind: "custom";
      readonly provider: string;
      readonly id: string;
      readonly name: string;
      /** Default: the custom provider's API, or the API of the built-in provider's first catalog model. */
      readonly api?: ProviderApi;
      readonly contextWindow: number;
      readonly maxTokens: number;
      readonly reasoning: boolean;
      /** The efforts it accepts. Default: every level up to `high` when it reasons, `off` otherwise. */
      readonly supportedThinkingLevels?: readonly ModelThinkingLevel[];
      readonly input: readonly ("text" | "image")[];
      readonly cost?: ModelCostRates;
    }
  | {
      readonly kind: "override";
      readonly provider: string;
      readonly modelId: string;
      readonly contextWindow?: number;
      readonly maxTokens?: number;
      readonly thinkingLevelMap?: ThinkingLevelMap;
    };

/** The owner's non-secret provider and model configuration, as stored and as published. */
export type ProviderConfig = {
  readonly providers: readonly ProviderSetting[];
  readonly models: readonly ModelSetting[];
};

export const MAX_CUSTOM_PROVIDERS = 32;
export const MAX_MODEL_SETTINGS = 256;
export const MAX_PROVIDER_HEADERS = 16;
export const MAX_CONTEXT_WINDOW = 10_000_000;
/** The most catalog models one provider's chosen list holds. */
export const MAX_CHOSEN_MODELS = 512;

/** What the pickers offer: `options.list`'s result. */
interface LegacyOptions {
  readonly models: readonly Choice[];
  readonly profiles: readonly Choice[];
  /** The model a conversation without its own runs on (`MIPI_MODEL`). */
  readonly defaultModel: string;
  /** Set when the live model list couldn't be read: the model picker is then unavailable. */
  readonly modelsError?: string;
}

export type Options = LegacyOptions | ModelOptions;

export type ProviderAuthSource = "vault" | "env" | "none";

/**
 * What MiPi last learned of a provider (MIPI-93), kept in memory only. `unchecked`: it has a key but nothing has asked
 * yet. `error.reason` is MiPi's own words, never the provider's answer.
 */
export type ProviderConnectionStatus =
  | { readonly state: "connected"; readonly checkedAt: number }
  | { readonly state: "no_key" }
  | { readonly state: "unchecked" }
  | { readonly state: "error"; readonly reason: string; readonly checkedAt: number };

export const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MODEL_MAX_TOKENS = 16_000;

/** One model a provider's `/models` list answered with (MIPI-93), with pi-ai's facts when its catalog has it. */
export interface DiscoveredModel {
  readonly id: string;
  readonly name: string;
  readonly api?: ProviderApi;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly reasoning?: boolean;
  readonly supportedThinkingLevels?: readonly ModelThinkingLevel[];
  readonly input?: readonly ("text" | "image")[];
  /** In pi-ai's catalog for this provider, so it can be chosen rather than added by hand. */
  readonly inCatalog: boolean;
}

/**
 * `POST /api/vault/providers/discover`'s body (MIPI-93): a saved provider, read with its own key, or a draft from the
 * add or edit form. A draft's `apiKey` is used for this one request and never kept or logged; it travels over HTTPS
 * only, never on the socket.
 */
export type ProviderDiscoverRequest =
  | { readonly kind: "saved"; readonly provider: string }
  | {
      readonly kind: "builtin";
      readonly provider: string;
      readonly baseUrl?: string;
      readonly apiKey?: string;
    }
  | {
      readonly kind: "custom";
      readonly baseUrl: string;
      readonly api: ProviderApi;
      readonly headers?: Readonly<Record<string, string>>;
      readonly apiKey?: string;
    };

const MAX_DRAFT_KEY_CHARACTERS = 4096;

function draftKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > MAX_DRAFT_KEY_CHARACTERS ||
    /[\r\n\0]/.test(value)
  )
    throw new InvalidClientCommand("apiKey must be one line of text");
  return value.trim();
}

/** A typed model ID and its target provider, checked at the HTTP boundary. */
export function parseModelLookupRequest(value: unknown): ModelRef {
  if (!isRecord(value)) throw new InvalidClientCommand("The model lookup must be an object");
  onlyKeys(value, ["provider", "modelId"], "A model lookup");
  return {
    provider: providerId(value.provider),
    modelId: modelId(value.modelId, "modelId"),
  };
}

/** A discover request's shape, at the HTTP trust boundary. URLs and headers are the agent's to check. */
export function parseProviderDiscoverRequest(value: unknown): ProviderDiscoverRequest {
  if (!isRecord(value)) throw new InvalidClientCommand("The discover request must be an object");
  switch (value.kind) {
    case "saved":
      onlyKeys(value, ["kind", "provider"], "A saved provider's discovery");
      return { kind: "saved", provider: providerId(value.provider) };
    case "builtin": {
      onlyKeys(value, ["kind", "provider", "baseUrl", "apiKey"], "A built-in draft");
      const apiKey = draftKey(value.apiKey);
      return {
        kind: "builtin",
        provider: providerId(value.provider),
        ...(value.baseUrl === undefined
          ? {}
          : { baseUrl: settingText(value.baseUrl, "baseUrl", MAX_URL_CHARACTERS) }),
        ...(apiKey === undefined ? {} : { apiKey }),
      };
    }
    case "custom": {
      onlyKeys(value, ["kind", "baseUrl", "api", "headers", "apiKey"], "A custom draft");
      const apiKey = draftKey(value.apiKey);
      const headers = parseHeaders(value.headers);
      return {
        kind: "custom",
        baseUrl: settingText(value.baseUrl, "baseUrl", MAX_URL_CHARACTERS),
        api: providerApi(value.api),
        ...(headers === undefined ? {} : { headers }),
        ...(apiKey === undefined ? {} : { apiKey }),
      };
    }
    default:
      throw new InvalidClientCommand('kind must be "saved", "builtin" or "custom"');
  }
}

/** `POST /api/vault/providers/discover`'s answer. */
export interface ProviderDiscoverResult {
  readonly status: "ok";
  readonly checkedAt: number;
  readonly models: readonly DiscoveredModel[];
}

export interface ModelProviderChoice extends Choice {
  /** Absent when an older agent supplies the provider list. */
  readonly authSource?: ProviderAuthSource;
  /** A Worker key is available for the shipped endpoint, even if an override or Vault key masks it. */
  readonly shippedEnvKey?: true;
  /** The endpoint it calls: a custom provider's base URL, or a built-in one's own (MIPI-91). Absent when unknown. */
  readonly baseUrl?: string;
  /**
   * On before any setting (OpenCode Go): deleting its setting resets it rather than removing it (MIPI-91). Absent
   * when false, and from an older agent.
   */
  readonly defaultOn?: true;
  /** What MiPi last learned of it (MIPI-93). Absent from an older agent. */
  readonly connection?: ProviderConnectionStatus;
  /**
   * `models` holds what this provider's own live list serves (MIPI-205): a saved model of its that isn't there is no
   * longer offered. Absent when it is off, has no key or no live list, its list couldn't be read, or the agent is older.
   */
  readonly liveModelsChecked?: true;
}

export interface OwnerProfile {
  readonly ownerName: string;
  readonly timeZone: string;
}

/** The profile an agent reports. Its zone may be newer than this browser's list, so any name is taken as it is. */
function readOwnerProfile(value: unknown): OwnerProfile {
  if (
    !isRecord(value) ||
    typeof value.ownerName !== "string" ||
    value.ownerName.trim() === "" ||
    typeof value.timeZone !== "string" ||
    value.timeZone.trim() === ""
  ) {
    throw new Error("Options owner profile is invalid");
  }
  return { ownerName: value.ownerName, timeZone: value.timeZone };
}

/** The profile the owner saves. */
function parseOwnerProfile(value: unknown): OwnerProfile {
  if (
    !isRecord(value) ||
    typeof value.ownerName !== "string" ||
    Array.from(value.ownerName.trim().normalize("NFKC")).length > MAX_USERNAME_CHARACTERS
  ) {
    throw new InvalidClientCommand("Use a display name of 1–40 characters.");
  }
  onlyKeys(value, ["ownerName", "timeZone"], "Owner profile");
  const ownerName = normalizeUsername(value.ownerName);
  if (!ownerName) throw new InvalidClientCommand("Enter a display name.");
  if (typeof value.timeZone !== "string" || !knownZone(value.timeZone)) {
    throw new InvalidClientCommand("Enter an IANA time zone such as Europe/London.");
  }
  return { ownerName, timeZone: zoneName(value.timeZone) };
}

export interface ModelOptions extends Omit<LegacyOptions, "models" | "defaultModel"> {
  readonly ownerProfile?: OwnerProfile;
  readonly models: readonly ModelChoice[];
  readonly providers: readonly ModelProviderChoice[];
  readonly tools: readonly Choice[];
  readonly defaultModel: ModelRef;
  readonly defaultThinkingLevel: ModelThinkingLevel;
  readonly compaction: CompactionPolicy;
  /** pi-ai's providers that `provider.save` can turn on (COD-270). Absent from an older agent. */
  readonly builtinProviders?: readonly ModelProviderChoice[];
  /** Configured custom providers that are currently disabled. */
  readonly disabledCustomProviders?: readonly ModelProviderChoice[];
  /** The owner's provider and model configuration (COD-270). Absent from an older agent. */
  readonly providerConfig?: ProviderConfig;
}

/** Omitted fields stay as they are. Null clears a saved setting; compaction replaces its whole override. */
export type ModelDefaultsPatch = {
  readonly ownerProfile?: OwnerProfile;
  readonly defaultModel?: ModelRef | null;
  readonly defaultThinkingLevel?: ModelThinkingLevel | null;
  readonly compaction?: Partial<CompactionPolicy> | null;
};

export const MAX_CHOICE_ID_CHARACTERS = 128;

/** One window of a provider's own allowance, such as OpenCode Go's rolling, weekly and monthly ones. */
export interface UsageWindow {
  readonly name: string;
  /** How much of the window's allowance is used, 0 to 100. */
  readonly percent: number;
  /** The provider refuses requests until the window resets. */
  readonly limited: boolean;
  /** Milliseconds since the Unix epoch. */
  readonly resetsAt: number;
}

/** What one provider says about its own usage, or why it couldn't be read. */
export type ProviderUsage =
  | {
      readonly provider: string;
      readonly label: string;
      readonly status: "ok";
      readonly windows: readonly UsageWindow[];
    }
  | {
      readonly provider: string;
      readonly label: string;
      readonly status: "unavailable";
      readonly reason: string;
    };

/** A provider whose usage limit holds MiPi now, with the line that says so. */
export interface ProviderLimitNotice {
  readonly provider: string;
  readonly label: string;
  /** Milliseconds since the Unix epoch; absent when the provider gave no reset time. */
  readonly resetAt?: number;
  readonly text: string;
}

/** Why background work is held now: paused (`MIPI_PAUSED`), the spend cap reached, or a provider's usage limit. */
export type HoldReason = "paused" | "spend-cap" | "provider-limit";

/**
 * What holds MiPi now, carried on every `session.snapshot` so a door can show it without reading usage (MIPI-81).
 * Absent when nothing holds it.
 */
export interface SessionHolds {
  readonly held?: HoldReason;
  readonly limits?: readonly ProviderLimitNotice[];
}

/** Token and cost counters summed from Pi Durable's `pi.usage`, all time, at pi-ai list prices. */
export interface UsageCounters {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** Part of `cacheWrite` kept for an hour; only when some provider reported the split. */
  readonly cacheWrite1h?: number;
  /** Part of `output` spent reasoning; only when some provider reported it. */
  readonly reasoning?: number;
  readonly totalTokens: number;
  /** Dollars, MiPi's estimate. */
  readonly cost: number;
}

/**
 * One model's all-time usage in this lane, every conversation together. `provider` is the provider id as recorded,
 * kept even when that provider is turned off or deleted; empty when the record named none.
 */
export interface ModelUsageRow extends UsageCounters {
  readonly provider: string;
  readonly modelId: string;
  /** No price is known for this model and its provider reported no cost: `cost` is 0 and the spend cap misses it (MIPI-189). */
  readonly unpriced?: true;
}

/** One tool's all-time usage in this lane: what a tool result reported (a side call it made, say). */
export interface ToolUsageRow extends UsageCounters {
  readonly tool: string;
}

/**
 * The usage readout (M9): MiPi's own spend estimate for today, its caps, each provider's own figures, and all-time
 * usage by model and tool (MIPI-81).
 */
export interface UsageReadout {
  readonly timeZone?: string;
  /** The local day the figures count, `YYYY-MM-DD`. */
  readonly day: string;
  /** Dollars MiPi spent today by its own estimate (pi-ai list prices), whatever the provider bills. */
  readonly spent: number;
  /** The daily spend cap in force, dollars; unset: no cap. */
  readonly cap?: number;
  /** The lane's own spend cap (`MIPI_DAILY_SPEND_CAP`); null: none. Absent from an older agent. */
  readonly capDefault?: number | null;
  /** The owner set the spend cap in force, or turned it off (MIPI-180). */
  readonly capCustom?: true;
  /** Why background work is held now. */
  readonly held?: HoldReason;
  readonly limits?: readonly ProviderLimitNotice[];
  /** Model rounds bot work took today, of the run cap in force. */
  readonly runs: {
    readonly used: number;
    readonly cap: number;
    /** The lane's own run cap (`MIPI_DAILY_RUN_CAP`). Absent from an older agent. */
    readonly defaultCap?: number;
    /** The owner set the cap in force (MIPI-180). */
    readonly custom?: true;
  };
  readonly providers: readonly ProviderUsage[];
  /** All time, by provider then cost; empty from an older agent. */
  readonly models: readonly ModelUsageRow[];
  /** All time, by tool; absent when no tool reported usage (and from an older agent). */
  readonly tools?: readonly ToolUsageRow[];
}

/** The most model rounds a day the owner can set. */
export const MAX_DAILY_RUN_CAP = 1_000_000;
/** The highest daily spend cap the owner can set, in dollars. */
export const MAX_DAILY_SPEND_CAP = 10_000;

/**
 * A change of the daily caps (MIPI-180), at least one of them. `default` goes back to the lane's own; `off` is no spend
 * cap. Only the owner sends it, from Settings → Usage; never a model tool, a relay route or an extension.
 */
export interface DailyCapsChange {
  readonly dailyRunCap?:
    | { readonly kind: "value"; readonly value: number }
    | { readonly kind: "default" };
  readonly dailySpendCap?:
    | { readonly kind: "value"; readonly value: number }
    | { readonly kind: "off" }
    | { readonly kind: "default" };
}

/** Why a round cap can't be set, or undefined when it can. The form and the agent both ask. */
export const runCapProblem = (value: number): string | undefined =>
  Number.isInteger(value) && value >= 0 && value <= MAX_DAILY_RUN_CAP
    ? undefined
    : `The daily round cap must be a whole number from 0 to ${MAX_DAILY_RUN_CAP.toLocaleString("en-US")}.`;

/** Why a spend cap can't be set, or undefined when it can. The form and the agent both ask. */
export const spendCapProblem = (value: number): string | undefined =>
  // An amount under a cent would round to 0, which holds everything: refused rather than guessed.
  Number.isFinite(value) && (value === 0 || value >= 0.01) && value <= MAX_DAILY_SPEND_CAP
    ? undefined
    : `The daily spend cap must be $0, or from $0.01 to $${MAX_DAILY_SPEND_CAP.toLocaleString("en-US")}.`;

/** How bad a diagnostic event is (COD-216). */
export const DIAG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type DiagLevel = (typeof DIAG_LEVELS)[number];

/** What came of the step a diagnostic event records: a status pill, decided by the emitter, never by a model. */
export const DIAG_OUTCOMES = ["ok", "held", "retry", "quiet", "fault", "refused"] as const;
export type DiagOutcome = (typeof DIAG_OUTCOMES)[number];

/** A diagnostic event's flat extra fields: ids, counts, statuses, durations. Never message content or secrets. */
export type DiagDetail = Readonly<Record<string, string | number | boolean>>;

/**
 * One diagnostic event (COD-216): a hop, a hold or a fault, recorded by core (`src/agent/diag.ts`). `id` is a
 * monotonic cursor; `source` names the boundary that emitted it (`do`, `harness`, `gate`, `provider`, `door:<name>`,
 * `ext:<name>`); `kind` is a dotted name such as `alarm.fired`.
 */
export interface DiagEvent {
  readonly id: number;
  /** Milliseconds since the Unix epoch. */
  readonly ts: number;
  readonly level: DiagLevel;
  readonly source: string;
  readonly kind: string;
  readonly outcome: DiagOutcome;
  /** One line, for the stream table. */
  readonly summary: string;
  readonly reqId?: string;
  readonly convId?: number;
  readonly taskId?: string;
  readonly durationMs?: number;
  readonly detail?: DiagDetail;
}

/** The most events one read returns (`GET /api/admin/events`, `diag.subscribe`). */
export const MAX_DIAG_EVENTS = 500;
export const DEFAULT_DIAG_TAIL = 200;

/** Why proactive work waits, as the diagnostics show it (the gates' `BotWorkHold`). */
export const DIAG_HOLDS = ["paused", "spend-cap", "provider-limit", "run-cap"] as const;
export const PROACTIVE_OUTCOMES = ["sent", "quiet", "failed", "stopped"] as const;

/** The agent's health beside its events (COD-235): what the Diagnostics page's summary strip and banner show. */
export interface DiagHealth {
  readonly state: "open" | "refused" | "maintenance";
  /** Why it is refused, or which maintenance runs. */
  readonly reason?: string;
  /** When the Durable Object's alarm is set for, ms since the epoch; absent when none is. */
  readonly alarmAt?: number;
  readonly alarmLostAt?: number;
  readonly held?: (typeof DIAG_HOLDS)[number];
  readonly heldUntil?: number;
  /** Schedules more than two hours past due with no known hold; 0 while not open. */
  readonly overdueSchedules: number;
  readonly lastProactiveRun?: {
    readonly at: number;
    readonly outcome: (typeof PROACTIVE_OUTCOMES)[number];
  };
}

/** Events and health together: the admin route's answer and `diag.subscribe`'s first page. */
export interface DiagSnapshot {
  readonly events: readonly DiagEvent[];
  readonly health: DiagHealth;
}

export {
  BOT_ACCESS,
  PERSONAL_CATEGORIES,
  HTTP_METHODS,
  MIN_SECRET_LENGTH,
  MIN_LOGIN_PASSWORD_LENGTH,
  MAX_SECRET_LENGTH,
  MAX_SECRET_AUDIT_ROWS,
  MAX_NAME,
  MAX_HINT,
  sameLoginSite,
  usernameRefusal,
  valueRefusal,
  SECRET_ID,
  TEMPORARY_LOGIN_TTL_MS,
  MAX_LOGIN_REQUEST_PATHS,
} from "./lib/vault.ts";
export type {
  AuditDecision,
  AuditRow,
  BotAccess,
  BotSecretInfo,
  BotSecretPatch,
  HttpMethod,
  LoginCsrf,
  NewBotSecret,
  PersonalCategory,
  PersonalItem,
  PersonalKeys,
  PersonalStatus,
  SecretAuditQuery,
  SecretPolicy,
  LoginRequest,
  MissingSecretRequest,
  SecretRequest,
  SiteLogin,
  VaultApprovalSubmission,
  VaultLoginResult,
  VaultLoginSubmission,
  VaultAudit,
  VaultItem,
  VaultList,
  VaultLock,
  VaultProviderInfo,
  PassphraseKdf,
  VaultChoice,
  VaultChoiceKind,
  VaultSetupField,
} from "./lib/vault.ts";

/**
 * Capabilities (COD-246): door-agnostic domain feature ids the agent advertises in every `session.snapshot`. Core's
 * own are below; an active extension adds its own (`MipiExtension.capabilities`). They name what the agent can do,
 * never how a door shows it: the web client maps them to its panels. Chat itself (sending, the transcript, the bots
 * list, reconnecting) is the door contract and has no capability. A capability the snapshot doesn't list is off, so
 * an older agent (no `capabilities` at all) turns every optional panel off rather than breaking the client.
 */
export const CORE_CAPABILITIES = [
  "chat.images",
  "chat.boundedHistory",
  "activity",
  "approvals",
  "bot.personality",
  "bot.toolGroups",
  "diagnostics",
  "history.search",
  "models.configure",
  "presence.visible",
  "run.control",
  "usage",
  "usage.configure",
  "owner.profile",
  "vault",
  "workers",
] as const;
export type CoreCapability = (typeof CORE_CAPABILITIES)[number];

/** A capability id: lower-case words joined by `-` or `.`, such as `usage` or `memory.search`. */
const CAPABILITY_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
export const MAX_CAPABILITY_ID_CHARACTERS = 64;

export const isCapabilityId = (value: string): boolean =>
  value.length <= MAX_CAPABILITY_ID_CHARACTERS && CAPABILITY_ID.test(value);

/**
 * An opt-in tool group's id (MIPI-153), named by an extension, such as `computers`: lower-case words joined by `-` or
 * `.`, like a capability's.
 */
export const isToolGroupId = (value: unknown): value is string =>
  typeof value === "string" && isCapabilityId(value);

/** The most tool groups one `conversation.configure` may switch. */
export const MAX_TOOL_GROUP_CHANGES = 16;

/** Capabilities as the snapshot sends them: deduplicated and sorted, so the same set is always the same frame. */
export const capabilityList = (ids: Iterable<string>): readonly string[] =>
  [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

// ---- Bot marks (MIPI-39) ----

/**
 * The web door's look for a bot's mark: how the web draws it, not part of the bot. The web door keeps it (its own
 * document, `src/doors/web/`), so every device shows the same look; a bot with none keeps the default (a face whose
 * shape and color come from its id). Only a main bot or a purpose bot has one; a cobot or side chat never shows a mark
 * of its own.
 */
export const BOT_MARKS_CAPABILITY = "bot.marks";

/**
 * MIPI-225: the agent takes the face shapes, and a look with `bot.create`. An older one has `bot.marks` alone and would
 * refuse them, so the client then draws the faces but offers no way to pick one.
 */
export const BOT_AVATARS_CAPABILITY = "bot.avatars";

/** The faces (MIPI-225), in the row order of `src/client/avatars.webp`. */
export const FACE_SHAPES = [
  "dip",
  "dome",
  "peak",
  "slope",
  "crown",
  "tabs",
  "crest",
  "flat",
] as const;
export type FaceShape = (typeof FACE_SHAPES)[number];

/** The Legacy marks, with their letters or emoji. */
export const LEGACY_SHAPES = ["squircle", "circle", "rounded", "hexagon"] as const;
export type LegacyShape = (typeof LEGACY_SHAPES)[number];

/** The shape says the style, Face or Legacy: nothing else is stored for it. */
export const BOT_MARK_SHAPES = [...FACE_SHAPES, ...LEGACY_SHAPES] as const;
export type BotMarkShape = (typeof BOT_MARK_SHAPES)[number];

export const isFaceShape = (shape: BotMarkShape): shape is FaceShape =>
  (FACE_SHAPES as readonly string[]).includes(shape);

/** What a mark carries: the bot's first letter ("Mi" for MiPi), up to two letters of the owner's, one emoji, or nothing. */
export type BotMarkText =
  | { readonly kind: "initial" }
  | { readonly kind: "letters"; readonly text: string }
  | { readonly kind: "emoji"; readonly text: string }
  | { readonly kind: "none" };

export interface BotLook {
  readonly shape: BotMarkShape;
  /** 0 to 359: the mark's colors all follow from it (`src/client/bot-colors.ts`). */
  readonly hue: number;
  /** What a Legacy mark carries. A face shows none, but keeps it for a switch back to Legacy. */
  readonly text: BotMarkText;
  /** The bot's chat takes MiPi's color (MIPI-226); left out, the bot's own. Its mark keeps its color either way. */
  readonly chatColor?: "mipi";
}

export interface BotMark {
  readonly conversationId: number;
  readonly look: BotLook;
}

/** The most UTF-16 units a mark's text may be, before it is split into characters. */
export const MAX_BOT_MARK_TEXT_CHARACTERS = 32;

const markGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** A character that tries to be an emoji: a pictograph, a flag letter, a keycap or a tag. */
const EMOJI_LIKE =
  /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u{20E3}|[\u{E0020}-\u{E007F}]/u;
/** One emoji element: a pictograph with its presentation and skin tone, a flag, or a keycap. */
const EMOJI_ELEMENT = String.raw`(?:\p{Extended_Pictographic}[\u{FE0E}\u{FE0F}]?\p{Emoji_Modifier}?|\p{Regional_Indicator}{2}|[0-9#*]\u{FE0F}?\u{20E3})`;
/**
 * A whole emoji and nothing else: elements joined by ZWJ (never one left trailing), or a subdivision flag (🏴 and its
 * tags). Anything more in the character (a ZWNJ, a stray tag, extra marks) is invisible text riding on it.
 */
const EMOJI_GRAPHEME = new RegExp(
  String.raw`^(?:\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}|${EMOJI_ELEMENT}(?:\u{200D}${EMOJI_ELEMENT})*)$`,
  "u",
);
/** A letter, digit, punctuation or symbol, with any marks on it: never a control, a format character or a space. */
const LETTER_GRAPHEME = /^[\p{L}\p{N}\p{P}\p{S}]\p{M}*$/u;
const INVISIBLE = "A mark's letters can't be spaces or invisible characters.";

/**
 * The text a mark carries, from what the owner typed: one emoji is `emoji` (ZWJ sequences, skin tones, flags and
 * keycaps are one character), one or two other characters are `letters`. A string is why it can't be: empty, too
 * long, invisible or control characters (inside an emoji too), or emoji mixed with letters. Both the editor and the
 * agent judge it here, so they never disagree.
 */
export function botMarkText(raw: string): BotMarkText | string {
  if (raw.length > MAX_BOT_MARK_TEXT_CHARACTERS)
    return "A mark holds at most two letters or one emoji.";
  const text = raw.trim();
  if (text.length === 0) return "A mark needs a letter or an emoji.";
  const characters = [...markGraphemes.segment(text)].map(({ segment }) => segment);
  const emoji = characters.filter((character) => EMOJI_LIKE.test(character));
  if (emoji.length > 0) {
    if (characters.length > 1) return "A mark holds one emoji, alone.";
    return EMOJI_GRAPHEME.test(text) ? { kind: "emoji", text } : INVISIBLE;
  }
  if (characters.length > 2) return "A mark holds at most two letters.";
  if (!characters.every((character) => LETTER_GRAPHEME.test(character))) return INVISIBLE;
  return { kind: "letters", text };
}

/** A look as the wire or the web door's document carries it; throws `Error` when it isn't one. */
export function parseBotLook(value: unknown): BotLook {
  if (!isRecord(value) || !isRecord(value.text)) throw new Error("A mark's look is invalid");
  const shape = value.shape;
  if (typeof shape !== "string" || !(BOT_MARK_SHAPES as readonly string[]).includes(shape)) {
    throw new Error(`A mark's shape is one of ${BOT_MARK_SHAPES.join(", ")}`);
  }
  const hue = value.hue;
  if (typeof hue !== "number" || !Number.isInteger(hue) || hue < 0 || hue > 359) {
    throw new Error("A mark's hue is a whole number from 0 to 359");
  }
  if (value.chatColor !== undefined && value.chatColor !== "mipi") {
    throw new Error("A mark's chat color is MiPi's, or left out");
  }
  return {
    shape: shape as BotMarkShape,
    hue,
    text: parseBotMarkText(value.text),
    ...(value.chatColor === undefined ? {} : { chatColor: value.chatColor }),
  };
}

function parseBotMarkText(value: Record<string, unknown>): BotMarkText {
  // `kind` is checked as a string first: the wire and stored documents are untrusted.
  switch (value.kind) {
    case "initial":
    case "none":
      return { kind: value.kind };
    case "letters":
    case "emoji": {
      if (typeof value.text !== "string") throw new Error("A mark's text is invalid");
      const text = botMarkText(value.text);
      if (typeof text === "string") throw new Error(text);
      if (text.kind !== value.kind || text.text !== value.text) {
        throw new Error(`A mark's ${value.kind} don't match its text`);
      }
      return text;
    }
    default:
      throw new Error("A mark's text is invalid");
  }
}

/** The marks the agent sends: one per bot that has a look, any that this client can't read left out (a newer agent's). */
function parseBotMarks(value: unknown): readonly BotMark[] {
  if (!Array.isArray(value)) throw new Error("Bot marks are invalid");
  return value.flatMap((mark: unknown) => {
    if (!isRecord(mark)) return [];
    try {
      return [
        {
          conversationId: requireId(mark.conversationId, "conversationId"),
          look: parseBotLook(mark.look),
        },
      ];
    } catch {
      return [];
    }
  });
}

/** What the owner picks along with a yes (MIPI-153), such as for how long. The first option is the default. */
export interface ApprovalChoice {
  readonly label: string;
  readonly options: readonly { readonly id: string; readonly label: string }[];
}

/** One tool call waiting for the owner's approval (COD-173), as the web shows it. */
/** The shape of a card's reason code (`ApprovalSummary.reasonCode`): lower-case words with dashes. */
export const APPROVAL_REASON_CODE = /^[a-z][a-z-]{0,39}$/;

export interface ApprovalSummary {
  /** What `approval.decide` names. */
  readonly id: string;
  readonly conversationId: number;
  readonly tool: string;
  /** One line: what the call will do. */
  readonly summary: string;
  /** Why it needs a yes. */
  readonly reason: string;
  /** Why it asks, as a stable code (MIPI-154), such as `data-going-outside`. Optional: older builds send none. */
  readonly reasonCode?: string;
  /** The call's arguments as JSON text, cut to `MAX_APPROVAL_ARGUMENTS_CHARACTERS`. */
  readonly arguments: string;
  /** When it times out (milliseconds since the epoch): then it counts as denied. */
  readonly expiresAt?: number;
  readonly secretRequest?: SecretRequest;
  /**
   * On the wire only (MIPI-117 review): a login card's request travels here, not in `secretRequest`, so a client built
   * before login cards ignores it instead of failing the whole list. The parser folds it into `secretRequest`.
   */
  readonly loginRequest?: LoginRequest;
  /** A browser card (MIPI-118 PR 3c): the owner is asked into the browser, or to turn it on. */
  readonly browserRequest?: BrowserRequest;
  /** Optional: a client that doesn't show it approves with the default. */
  readonly choice?: ApprovalChoice;
}

export const APPROVAL_DECISIONS = ["approve", "deny"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/** What a message does while a run is going: wait for its answer, or join it after the current tool round. */
export type PromptMode = "followUp" | "steer";

export type ClientCommand =
  | {
      readonly type: "presence.typing";
      readonly conversationId: number;
      readonly typing: boolean;
    }
  | {
      /**
       * Whether the page is on screen (MIPI-134), sent on connect and on every visibility change: a hidden tab doesn't
       * count as the owner watching, so notices and Web Push alerts go out. No request id and no answer, as typing.
       */
      readonly type: "presence.visible";
      readonly visible: boolean;
    }
  | {
      readonly type: "conversation.open";
      readonly requestId: string;
      readonly conversationId: number;
      readonly from?: number;
    }
  | {
      /** A page of a conversation's transcript, for entries outside the view's window. */
      readonly type: "conversation.entries";
      readonly requestId: string;
      readonly conversationId: number;
      readonly minEntryId?: number;
      readonly maxEntryId?: number;
      readonly order: "ascending" | "descending";
      readonly limit: number;
    }
  | {
      /** Makes a purpose bot (COD-197): its purpose becomes its fixed instructions. */
      readonly type: "bot.create";
      readonly requestId: string;
      readonly name: string;
      readonly purpose: string;
      readonly profile: string;
      /** Its look in the web door (MIPI-225), saved with it. Only with `bot.avatars`; left out, the default. */
      readonly look?: BotLook;
    }
  | {
      /**
       * Opens a side chat (MIPI-136): the owner's own chat, under no bot. Only bots make cobots, with their tools; the
       * web's `cobot.create` before it is refused with a reload hint.
       */
      readonly type: "chat.create";
      readonly requestId: string;
      readonly name: string;
    }
  | {
      /** Renames a bot, cobot or side chat. A bot's purpose, and so its prompt, stays. */
      readonly type: "bot.rename";
      readonly requestId: string;
      readonly conversationId: number;
      readonly name: string;
    }
  | {
      /** Binds an owner-configurable door to a live bot. */
      readonly type: "bot.bind";
      readonly requestId: string;
      readonly conversationId: number;
      readonly channel: string;
    }
  | {
      /**
       * Archives a bot and its cobots (COD-198), or one cobot (COD-233) or side chat (MIPI-136) alone: it stops working
       * and keeps all its data. Never MiPi.
       */
      readonly type: "bot.archive";
      readonly requestId: string;
      readonly conversationId: number;
    }
  | {
      /** Restores an archived bot, its cobots, bindings and held reminders (COD-198), or a cobot or side chat alone. */
      readonly type: "bot.restore";
      readonly requestId: string;
      readonly conversationId: number;
    }
  | {
      readonly type: "conversation.fork";
      readonly requestId: string;
      readonly conversationId: number;
      readonly entryId: number;
    }
  | {
      readonly type: "prompt.placement";
      readonly requestId: string;
      readonly conversationId: number;
      readonly originalRequestId: string;
    }
  | {
      readonly type: "prompt.submit";
      readonly images?: readonly Attachment[];
      readonly requestId: string;
      readonly conversationId: number;
      readonly content: string;
      /** While a run is going. Default `steer`: read within the run (MIPI-157). `followUp` waits for it to end. */
      readonly mode?: PromptMode;
    }
  | {
      /** The models and tool profiles a conversation can switch to. */
      readonly type: "options.list";
      readonly requestId: string;
    }
  | {
      /** The usage readout: today's spend, the caps, and each provider's own figures. */
      readonly type: "usage.read";
      readonly requestId: string;
    }
  | ({
      /** Changes the daily caps (MIPI-180, `usage.configure`). The result carries the usage readout. */
      readonly type: "usage.caps.update";
      readonly requestId: string;
    } & DailyCapsChange)
  | ({
      readonly type: "settings.update";
      readonly requestId: string;
    } & ModelDefaultsPatch)
  | {
      /** Adds or replaces one provider's non-secret settings (COD-270). */
      readonly type: "provider.save";
      readonly requestId: string;
      readonly provider: ProviderSetting;
      /** Null requires that no provider setting has been saved. */
      readonly expectedProvider?: ProviderSetting | null;
    }
  | {
      /** Removes a custom provider with its models, or a built-in provider's setting. */
      readonly type: "provider.delete";
      readonly requestId: string;
      readonly providerId: string;
    }
  | {
      /** Adds or replaces a custom model or a catalog model's override. */
      readonly type: "model.save";
      readonly requestId: string;
      readonly model: ModelSetting;
    }
  | {
      /** Removes a custom model or a catalog model's override. */
      readonly type: "model.delete";
      readonly requestId: string;
      readonly provider: string;
      readonly modelId: string;
    }
  | {
      /** Changes a conversation's settings from its next request. */
      readonly type: "conversation.configure";
      readonly requestId: string;
      readonly conversationId: number;
      readonly model?: string | ModelRef | null;
      readonly thinkingLevel?: ModelThinkingLevel | null;
      readonly compaction?: Partial<CompactionPolicy> | null;
      readonly profile?: string | null;
      /** A main or purpose bot's personality (MIPI-147); null or the default with no note goes back to the default. */
      readonly personality?: BotPersonality | null;
      /**
       * Turns MiPi's or a purpose bot's opt-in tool groups on (`true`) or off (`false`), by id (MIPI-153); groups not
       * named stay as they are. Its cobots follow. Only the owner sends it; never a model tool.
       */
      readonly toolGroups?: Readonly<Record<string, boolean>>;
    }
  | {
      /**
       * Starts the diagnostic live tail on this socket (COD-235): the result carries the newest `limit` events (or those
       * after `after`) and the health, then each new event comes as `diag.event`. Kept across hibernation.
       */
      readonly type: "diag.subscribe";
      readonly requestId: string;
      readonly limit?: number;
      readonly after?: number;
    }
  | {
      /** Stops the live tail on this socket. */
      readonly type: "diag.unsubscribe";
      readonly requestId: string;
    }
  | {
      /** Sets a bot's look in the web door (MIPI-39), or clears it back to the default with null. */
      readonly type: "bot.mark";
      readonly requestId: string;
      readonly conversationId: number;
      readonly look: BotLook | null;
    }
  | {
      /**
       * Stops a conversation's run (MIPI-71, `run.control`). Queued web messages come back in the result (`withdrawn`);
       * other doors' stay queued and run next. A retry with the same request id stops nothing again.
       */
      readonly type: "conversation.stop";
      readonly requestId: string;
      readonly conversationId: number;
    }
  | {
      /**
       * Stops everything `parentId` (MiPi or a purpose bot) has open on the bot `conversationId` (MIPI-157 PR 4,
       * `workers`), and tells the parent. Answers with `withdrawn`, as `conversation.stop` does, and is retried like it.
       */
      readonly type: "worker.stop";
      readonly requestId: string;
      readonly conversationId: number;
      readonly parentId: number;
    }
  | {
      /** Sends a queued web message now (MIPI-71, `run.control`): it steers the running turn instead of waiting for it. */
      readonly type: "queued.steer";
      readonly requestId: string;
      readonly conversationId: number;
      readonly submissionId: number;
    }
  | {
      /**
       * Searches message text across the owner's conversations (MIPI-132): MiPi, purpose bots, cobots and side chats,
       * and archived ones with `includeArchived`. Never a subagent's. Answered from the transcripts, with no model.
       */
      readonly type: "history.search";
      readonly requestId: string;
      readonly query: string;
      readonly includeArchived?: boolean;
    }
  | {
      /** The owner's answer to a pending approval (COD-173): the call runs, or the model is told it was denied. */
      readonly type: "approval.decide";
      readonly requestId: string;
      readonly approvalId: string;
      readonly decision: ApprovalDecision;
      readonly note?: string;
      /** The option picked with a yes (`ApprovalSummary.choice`). Absent: the default. */
      readonly choice?: string;
    };
export type ClientCommandType = Exclude<
  ClientCommand["type"],
  "presence.typing" | "presence.visible"
>;

export type CommandResult =
  | {
      readonly type: "command.result";
      readonly command: ClientCommandType;
      readonly requestId: string;
      readonly ok: true;
      readonly conversationId?: number;
      readonly submissionId?: number;
      readonly placement?: number | "pending" | "terminal";
      /** For `conversation.entries`. */
      readonly page?: { readonly items: readonly EntryRecord[]; readonly next?: Cursor };
      /** For `options.list`. */
      readonly options?: Options;
      /** For `usage.read` and `usage.caps.update`. */
      readonly usage?: UsageReadout;
      /** For `diag.subscribe`. */
      readonly diag?: DiagSnapshot;
      /** For `conversation.stop` and `worker.stop`: the queued web messages it withdrew, oldest first, without their stamps. */
      readonly withdrawn?: readonly string[];
      /** For `history.search`. */
      readonly search?: HistorySearchAnswer;
    }
  | {
      readonly type: "command.result";
      readonly command: ClientCommandType;
      readonly requestId: string;
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
      };
    };

/** One message `history.search` found (MIPI-132). */
export interface HistorySearchHit {
  readonly conversationId: number;
  readonly entryId: number;
  readonly role: "user" | "assistant";
  /** Who sent a user message that isn't the owner's (MIPI-253). An older agent never says. */
  readonly sender?: MessageSender;
  /** The text around the match, `…` where it was cut. */
  readonly snippet: string;
  /** The match inside `snippet`, in UTF-16 code units, for the highlight. */
  readonly matchStart: number;
  readonly matchLength: number;
  readonly timestamp?: number;
}

/** What `history.search` answers: the query it ran, newest matches first, and why it stopped. */
export interface HistorySearchAnswer {
  readonly query: string;
  readonly includeArchived: boolean;
  readonly matches: readonly HistorySearchHit[];
  /** More messages matched than were sent. */
  readonly moreMatches: boolean;
  /** The search read as many messages as it may and stopped: older ones weren't searched. */
  readonly scanLimitHit: boolean;
}

/**
 * What a bot is doing for its parent now. `queued`: the parent's work waits there, behind someone else's run or a pause.
 * `tools`: the calls that run, by tool id. Never the text it writes.
 */
export type WorkerActivity =
  | { readonly kind: "queued" }
  | { readonly kind: "thinking" }
  | { readonly kind: "tools"; readonly names: readonly string[] }
  | { readonly kind: "approval" }
  | { readonly kind: "stopping" };

/** The open work one parent (MiPi or a purpose bot) has with one bot (MIPI-157 PR 4). Never another sender's. */
export interface WorkerSummary {
  readonly conversationId: number;
  readonly parentId: number;
  /** The task it is on, or the first one waiting, as the parent worded it: one line, cut to `MAX_WORKER_TASK_CHARACTERS`. */
  readonly task: string;
  /** The parent's other open tasks there. */
  readonly more: number;
  readonly activity: WorkerActivity;
  /** The steps it is working through for this parent (MIPI-174). Absent from an older agent, and when it has no plan. */
  readonly plan?: PlanSummary;
}

// ---- Plans (MIPI-174) ----

export const PLAN_STEP_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

export interface PlanStep {
  /** Stays the same while the step's words do, from one list to the next. */
  readonly id: string;
  readonly content: string;
  readonly status: PlanStepStatus;
}

export interface PlanSummary {
  readonly entries: readonly PlanStep[];
  readonly updatedAt: number;
}

/** The plan of a chat that is open in a tab, whoever it works for. */
export interface ConversationPlan extends PlanSummary {
  readonly conversationId: number;
}

export const isPlanStepOpen = ({ status }: Pick<PlanStep, "status">): boolean =>
  status === "pending" || status === "in_progress";

/** How far a plan is: a dropped step doesn't count. `current`: the step in progress, or else the next one. */
export function planProgress<Step extends Pick<PlanStep, "status">>(
  entries: readonly Step[],
): { readonly completed: number; readonly total: number; readonly current: Step | undefined } {
  return {
    completed: entries.filter(({ status }) => status === "completed").length,
    total: entries.filter(({ status }) => status !== "cancelled").length,
    current:
      entries.find(({ status }) => status === "in_progress") ??
      entries.find(({ status }) => status === "pending"),
  };
}

/** The longest a `WorkerSummary`'s task runs. */
export const MAX_WORKER_TASK_CHARACTERS = 140;

/** The whole session as one frame: the conversation list, what runs, what the agent offers, and what holds it. */
export interface SessionSnapshot {
  readonly conversations: readonly ConversationSummary[];
  readonly activity?: TaskGraph;
  /** What the agent can do beyond chat (`CORE_CAPABILITIES` and extensions'); absent from an older agent. */
  readonly capabilities?: readonly string[];
  /** What holds MiPi now; absent when nothing does, and from an older agent. */
  readonly holds?: SessionHolds;
}

export type ServerEvent =
  | { readonly type: "options.updated"; readonly options: ModelOptions }
  | {
      readonly type: "session.snapshot";
      readonly session: SessionSnapshot;
    }
  | {
      readonly type: "conversation.created";
      readonly conversation: ConversationSummary;
    }
  | {
      /** A conversation's newest entry, sent as entries are stored: the list's unread dots, with no extra reads. */
      readonly type: "conversation.head";
      readonly conversationId: number;
      readonly latestEntryId: number;
    }
  | {
      readonly type: "session.activity";
      readonly activity: TaskGraph;
    }
  | {
      /** The conversation's view, as a watch starts: a window over its transcript and its built-in documents. */
      readonly type: "conversation.view";
      readonly conversationId: number;
      readonly view: ConversationView;
    }
  | {
      /** Changes to the view sent last, as Chord operations. */
      readonly type: "conversation.ops";
      readonly conversationId: number;
      readonly ops: readonly Op[];
    }
  | {
      readonly type: "presence.typing";
      readonly conversationId: number;
      readonly usernames: readonly string[];
    }
  | {
      /** One new diagnostic event, sent only to sockets that subscribed (`diag.subscribe`). */
      readonly type: "diag.event";
      readonly event: DiagEvent;
    }
  | {
      /** Every bot's look in the web door (MIPI-39), with `bot.marks`: on connect, then to every socket on each change. */
      readonly type: "bot.marks";
      readonly marks: readonly BotMark[];
    }
  | {
      /** Every tool call waiting for the owner's approval, in every bot (COD-173): on connect, then on each change. */
      readonly type: "approvals.list";
      readonly approvals: readonly ApprovalSummary[];
    }
  | {
      /** The work bots are doing for one another (MIPI-157 PR 4, `workers`): on connect, then on each change. */
      readonly type: "workers.list";
      readonly workers: readonly WorkerSummary[];
      /** The plans of the chats open in any tab (MIPI-174, `plans`). Absent from an older agent, and when there are none. */
      readonly plans?: readonly ConversationPlan[];
    }
  | CommandResult
  | {
      readonly type: "error";
      readonly error: {
        readonly code: string;
        readonly message: string;
      };
    };

/**
 * A frame this client doesn't know (COD-246), from a newer or older agent: an event type it has never heard of, or a
 * `command.result` for a command it never sends (`rawType: "command.result:<command>"`). The client ignores it, so
 * version skew and rollbacks never close the socket. Only `parseServerEventEnvelope` makes one; the agent never sends
 * it, so `ServerEvent` (what the agent sends) leaves it out.
 */
export interface UnknownServerEvent {
  readonly type: "unknown";
  readonly rawType: string;
}

/** What `parseServerEventEnvelope` reads off the wire: a known event, or one to ignore. */
export type ReceivedServerEvent = ServerEvent | UnknownServerEvent;

export class InvalidClientCommand extends Error {}
export class OversizedFrame extends InvalidClientCommand {}
export class InvalidAttachments extends InvalidClientCommand {
  readonly requestId: string;
  constructor(requestId: string, message: string) {
    super(message);
    this.requestId = requestId;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireRequestId = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_REQUEST_ID_CHARACTERS) {
    throw new InvalidClientCommand(
      `requestId must be a non-empty string of at most ${MAX_REQUEST_ID_CHARACTERS} characters`,
    );
  }
  // In Unicode mode a surrogate pair is one code point, outside this range.
  if (value.includes("\0") || /[\uD800-\uDFFF]/u.test(value)) {
    throw new InvalidClientCommand(
      "requestId must be well-formed Unicode and contain no NUL characters",
    );
  }
  return value;
};

const requirePromptMode = (value: unknown): PromptMode => {
  if (value !== "followUp" && value !== "steer") {
    throw new InvalidClientCommand("mode must be followUp or steer");
  }
  return value;
};

const requireId = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidClientCommand(`${name} must be a positive integer`);
  }
  return value;
};

const optionalId = (value: unknown, name: string): number | undefined =>
  value === undefined ? undefined : requireId(value, name);

/** An entry bound: an exclusive bound turned inclusive can be 0. */
const optionalCommandId = (value: unknown, name: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidClientCommand(`${name} must be a non-negative integer`);
  }
  return value;
};

/** A bot's name or purpose: text, trimmed, not empty, at most `max` characters (counted as the agent counts them). */
const botText = (value: unknown, name: string, max: number): string => {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidClientCommand(`${name} must contain text`);
  }
  if ([...value.trim()].length > max) {
    throw new InvalidClientCommand(`${name} cannot exceed ${max} characters`);
  }
  return value.trim();
};

const optionalChoiceId = (value: unknown, name: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CHOICE_ID_CHARACTERS) {
    throw new InvalidClientCommand(
      `${name} must be a non-empty string of at most ${MAX_CHOICE_ID_CHARACTERS} characters`,
    );
  }
  return value;
};

function parseModelProviders(value: unknown, name = "options.providers"): ModelProviderChoice[] {
  const choices = parseChoices(value, name);
  return choices.map((choice, index) => {
    // Each field is optional: an older agent sends none of them.
    const { authSource, shippedEnvKey, baseUrl, defaultOn, connection, liveModelsChecked } = (
      value as {
        authSource?: unknown;
        shippedEnvKey?: unknown;
        baseUrl?: unknown;
        defaultOn?: unknown;
        connection?: unknown;
        liveModelsChecked?: unknown;
      }[]
    )[index]!;
    if (
      authSource !== undefined &&
      authSource !== "vault" &&
      authSource !== "env" &&
      authSource !== "none"
    )
      throw new Error(name + " authSource is invalid");
    if (shippedEnvKey !== undefined && shippedEnvKey !== true)
      throw new Error(name + " shippedEnvKey is invalid");
    if (baseUrl !== undefined && typeof baseUrl !== "string")
      throw new Error(name + " baseUrl is invalid");
    if (defaultOn !== undefined && defaultOn !== true)
      throw new Error(name + " defaultOn is invalid");
    return {
      ...choice,
      ...(authSource === undefined ? {} : { authSource }),
      ...(shippedEnvKey === undefined ? {} : { shippedEnvKey }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(defaultOn === undefined ? {} : { defaultOn }),
      ...(connection === undefined ? {} : { connection: parseConnection(connection, name) }),
      // Only a hint for Settings: anything but `true` reads as absent, not as a broken list.
      ...(liveModelsChecked === true ? { liveModelsChecked } : {}),
    };
  });
}

/** A provider's connection status from an agent. An unknown state is refused, as any other bad field is. */
function parseConnection(value: unknown, name: string): ProviderConnectionStatus {
  if (!isRecord(value)) throw new Error(name + " connection is invalid");
  const checkedAt = (): number => {
    if (typeof value.checkedAt !== "number" || !Number.isFinite(value.checkedAt))
      throw new Error(name + " connection checkedAt is invalid");
    return value.checkedAt;
  };
  switch (value.state) {
    case "connected":
      return { state: "connected", checkedAt: checkedAt() };
    case "no_key":
      return { state: "no_key" };
    case "unchecked":
      return { state: "unchecked" };
    case "error":
      if (typeof value.reason !== "string") throw new Error(name + " connection reason is invalid");
      return { state: "error", reason: value.reason, checkedAt: checkedAt() };
    default:
      throw new Error(name + " connection state is invalid");
  }
}

const parseChoices = (value: unknown, name: string): Choice[] => {
  if (!Array.isArray(value)) throw new Error(`${name} is invalid`);
  return value.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string") {
      throw new Error(`${name} is invalid`);
    }
    if (item.label !== undefined && typeof item.label !== "string") {
      throw new Error(name + " label is invalid");
    }
    return {
      id: item.id,
      name: item.name,
      ...(item.label === undefined ? {} : { label: item.label }),
    };
  });
};

const isThinkingLevel = (value: unknown): value is ModelThinkingLevel =>
  (MODEL_THINKING_LEVELS as readonly unknown[]).includes(value);

function parseThinkingLevel(value: unknown): ModelThinkingLevel {
  if (!isThinkingLevel(value)) throw new InvalidClientCommand("Invalid thinking level");
  return value;
}

function parseModelRef(value: unknown): ModelRef {
  if (!isRecord(value)) throw new InvalidClientCommand("A model needs a provider and modelId");
  const provider = optionalChoiceId(value.provider, "provider");
  const modelId = optionalChoiceId(value.modelId, "modelId");
  if (provider === undefined || modelId === undefined) {
    throw new InvalidClientCommand("A model needs a provider and modelId");
  }
  return { provider, modelId };
}

function parseCompaction(value: unknown): Partial<CompactionPolicy> {
  if (!isRecord(value)) throw new InvalidClientCommand("compaction must be an object");
  const policy: Partial<CompactionPolicy> = {};
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean")
      throw new InvalidClientCommand("enabled must be a boolean");
    policy.enabled = value.enabled;
  }
  for (const key of ["reserveTokens", "keepRecentTokens", "backgroundTokens"] as const) {
    const tokens = value[key];
    if (tokens === undefined) continue;
    if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) {
      throw new InvalidClientCommand(key + " must be a nonnegative integer");
    }
    policy[key] = tokens;
  }
  if (Object.keys(value).some((key) => !Object.hasOwn(policy, key))) {
    throw new InvalidClientCommand("Unknown compaction setting");
  }
  return policy;
}

// ---- Provider and model settings (COD-270) ----

/** A provider id: lowercase letters, digits and dashes, as pi-ai names its own. */
export const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/**
 * A field that looks like it carries a secret (`apiKey`, `api_key`, `accessToken`, `password`): refused with a clear
 * reason in a provider or model setting. `maxTokens` is a count, not a token, so `token` counts only at the end.
 */
const SECRET_FIELD =
  /api.?key|secret|password|credential|token$|^(key|auth|authorization|bearer)$/i;
const MAX_HEADER_VALUE_CHARACTERS = 1024;
export const MAX_MODEL_ID_CHARACTERS = 200;
const MAX_URL_CHARACTERS = 2048;
export const MAX_COST_PER_MILLION = 10_000;

/** Throws when a setting names a field that looks like a key: keys never travel over the socket. */
function refuseSecretFields(value: Record<string, unknown>, name: string): void {
  const field = Object.keys(value).find((key) => SECRET_FIELD.test(key));
  if (field !== undefined) {
    throw new InvalidClientCommand(
      `${name} can't carry ${field}: API keys are not sent over the session socket`,
    );
  }
}

function settingText(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidClientCommand(`${name} must contain text`);
  }
  const text = value.trim();
  if (text.length > max) throw new InvalidClientCommand(`${name} cannot exceed ${max} characters`);
  return text;
}

function providerId(value: unknown, name = "provider"): string {
  if (typeof value !== "string" || !PROVIDER_ID.test(value)) {
    throw new InvalidClientCommand(
      `${name} must be lowercase letters, digits and dashes, at most 63 characters`,
    );
  }
  return value;
}

function modelId(value: unknown, name: string): string {
  const id = settingText(value, name, MAX_MODEL_ID_CHARACTERS);
  if (/\s/.test(id)) throw new InvalidClientCommand(`${name} can't contain spaces`);
  return id;
}

function providerApi(value: unknown): ProviderApi {
  if (!(PROVIDER_APIS as readonly unknown[]).includes(value)) {
    throw new InvalidClientCommand(`api must be one of ${PROVIDER_APIS.join(", ")}`);
  }
  return value as ProviderApi;
}

/**
 * A token count's type. Its range, and how it compares with the other limits, are the agent's to check
 * (`refusedModel` in `provider-config.ts`): a form typo then comes back as a refused command, and the socket stays open.
 */
function tokenCount(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new InvalidClientCommand(`${name} must be an integer`);
  }
  return value;
}

const optionalTokenCount = (value: unknown, name: string): number | undefined =>
  value === undefined ? undefined : tokenCount(value, name);

function parseHeaders(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new InvalidClientCommand("headers must be an object");
  const entries = Object.entries(value);
  if (entries.length > MAX_PROVIDER_HEADERS) {
    throw new InvalidClientCommand(`At most ${MAX_PROVIDER_HEADERS} headers`);
  }
  const headers: Record<string, string> = {};
  for (const [name, text] of entries) {
    if (!HEADER_NAME.test(name)) throw new InvalidClientCommand(`${name} is not a header name`);
    if (
      typeof text !== "string" ||
      text.length > MAX_HEADER_VALUE_CHARACTERS ||
      /[\r\n\0]/.test(text)
    ) {
      throw new InvalidClientCommand(
        `Header ${name} must be one line of at most ${MAX_HEADER_VALUE_CHARACTERS} characters`,
      );
    }
    headers[name] = text;
  }
  return entries.length === 0 ? undefined : headers;
}

/** A tool group switch from the client (MIPI-153): at least one known-shaped id, each `true` or `false`. */
function parseToolGroups(value: unknown): Readonly<Record<string, boolean>> {
  if (!isRecord(value)) throw new InvalidClientCommand("toolGroups must be an object");
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > MAX_TOOL_GROUP_CHANGES) {
    throw new InvalidClientCommand(`toolGroups must switch 1 to ${MAX_TOOL_GROUP_CHANGES} groups`);
  }
  const groups: Record<string, boolean> = {};
  for (const [id, on] of entries) {
    if (!isToolGroupId(id)) throw new InvalidClientCommand("toolGroups names an invalid group");
    if (typeof on !== "boolean") throw new InvalidClientCommand("Each tool group is true or false");
    groups[id] = on;
  }
  return groups;
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[], name: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra !== undefined) throw new InvalidClientCommand(`${name} has an unknown field: ${extra}`);
}

/**
 * A personality from the client (MIPI-147): only `preset` and `note`, a known preset, and a note at most
 * `MAX_PERSONALITY_NOTE_CHARACTERS` code points once normalized (an empty one is dropped).
 */
export function parseBotPersonality(value: unknown): BotPersonality {
  if (!isRecord(value)) throw new InvalidClientCommand("personality must be an object");
  refuseSecretFields(value, "A personality");
  onlyKeys(value, ["preset", "note"], "A personality");
  if (!isPersonalityPreset(value.preset)) {
    throw new InvalidClientCommand("personality.preset must be default, warm, playful or formal");
  }
  if (value.note !== undefined && typeof value.note !== "string") {
    throw new InvalidClientCommand("personality.note must be text");
  }
  const note = value.note === undefined ? undefined : normalizePersonalityNote(value.note);
  if (note !== undefined && [...note].length > MAX_PERSONALITY_NOTE_CHARACTERS) {
    throw new InvalidClientCommand(
      `personality.note cannot exceed ${MAX_PERSONALITY_NOTE_CHARACTERS} characters`,
    );
  }
  return { preset: value.preset, ...(note === undefined ? {} : { note }) };
}

/**
 * A personality read back off the wire or from storage, forgivingly: a preset this build doesn't know (from a newer
 * one) reads as the default, and a note that isn't text is dropped. Never throws.
 */
export function readBotPersonality(value: unknown): BotPersonality | undefined {
  if (!isRecord(value)) return undefined;
  const preset = isPersonalityPreset(value.preset) ? value.preset : "default";
  const note = typeof value.note === "string" ? normalizePersonalityNote(value.note) : undefined;
  return { preset, ...(note === undefined ? {} : { note }) };
}

/** A provider setting's shape. Its URL, headers and references are checked by the agent (`provider-config.ts`). */
export function parseProviderSetting(value: unknown): ProviderSetting {
  if (!isRecord(value)) throw new InvalidClientCommand("provider must be an object");
  refuseSecretFields(value, "A provider");
  if (typeof value.enabled !== "boolean") {
    throw new InvalidClientCommand("enabled must be a boolean");
  }
  switch (value.kind) {
    case "builtin": {
      onlyKeys(
        value,
        ["kind", "id", "enabled", "chosenModels", "baseUrl", "removed"],
        "A built-in provider",
      );
      if (value.removed !== undefined && value.removed !== true)
        throw new InvalidClientCommand("removed must be true when present");
      if (value.removed === true && value.enabled)
        throw new InvalidClientCommand("A removed provider can't be enabled");
      const chosen = parseChosenModels(value.chosenModels);
      return {
        kind: "builtin",
        id: providerId(value.id, "id"),
        enabled: value.enabled,
        ...(chosen === undefined ? {} : { chosenModels: chosen }),
        ...(value.baseUrl === undefined
          ? {}
          : { baseUrl: settingText(value.baseUrl, "baseUrl", MAX_URL_CHARACTERS) }),
        ...(value.removed === true ? { removed: true as const } : {}),
      };
    }
    case "custom": {
      onlyKeys(
        value,
        ["kind", "id", "name", "baseUrl", "api", "headers", "enabled"],
        "A custom provider",
      );
      const headers = parseHeaders(value.headers);
      return {
        kind: "custom",
        id: providerId(value.id, "id"),
        name: settingText(value.name, "name", 80),
        baseUrl: settingText(value.baseUrl, "baseUrl", MAX_URL_CHARACTERS),
        api: providerApi(value.api),
        ...(headers === undefined ? {} : { headers }),
        enabled: value.enabled,
      };
    }
    default:
      throw new InvalidClientCommand('A provider\'s kind must be "builtin" or "custom"');
  }
}

/** A chosen-model list: distinct catalog ids, in the owner's order. Whether each is in the catalog is the agent's. */
function parseChosenModels(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value))
    throw new InvalidClientCommand("chosenModels must be a list of model ids");
  if (value.length > MAX_CHOSEN_MODELS)
    throw new InvalidClientCommand(`At most ${MAX_CHOSEN_MODELS} chosen models`);
  const ids = value.map((id) => modelId(id, "A chosen model"));
  if (new Set(ids).size !== ids.length)
    throw new InvalidClientCommand("chosenModels lists a model twice");
  return ids;
}

function parseCost(value: unknown): ModelCostRates | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new InvalidClientCommand("cost must be an object");
  onlyKeys(value, ["input", "output", "cacheRead", "cacheWrite"], "cost");
  const rate = (key: string, fallback?: number): number => {
    const rate = value[key] ?? fallback;
    // The range is the agent's to check (`refusedModel`).
    if (typeof rate !== "number" || !Number.isFinite(rate)) {
      throw new InvalidClientCommand(`cost.${key} must be a number of dollars per million tokens`);
    }
    return rate;
  };
  return {
    input: rate("input"),
    output: rate("output"),
    cacheRead: rate("cacheRead", 0),
    cacheWrite: rate("cacheWrite", 0),
  };
}

function parseThinkingLevelMap(value: unknown): ThinkingLevelMap | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new InvalidClientCommand("thinkingLevelMap must be an object");
  const map: Partial<Record<ModelThinkingLevel, string | null>> = {};
  for (const [level, mapped] of Object.entries(value)) {
    if (!isThinkingLevel(level)) throw new InvalidClientCommand(`${level} is not a thinking level`);
    if (
      mapped !== null &&
      (typeof mapped !== "string" || mapped.length === 0 || mapped.length > 64)
    ) {
      throw new InvalidClientCommand(
        `thinkingLevelMap.${level} must be null or a provider value of at most 64 characters`,
      );
    }
    map[level] = mapped;
  }
  // An empty map changes nothing: as if left out, so an override still needs a real change.
  return Object.keys(map).length === 0 ? undefined : map;
}

/** A model setting's shape. Whether its provider and catalog model exist is checked by the agent. */
export function parseModelSetting(value: unknown): ModelSetting {
  if (!isRecord(value)) throw new InvalidClientCommand("model must be an object");
  refuseSecretFields(value, "A model");
  switch (value.kind) {
    case "custom": {
      onlyKeys(
        value,
        [
          "kind",
          "provider",
          "id",
          "name",
          "api",
          "contextWindow",
          "maxTokens",
          "reasoning",
          "supportedThinkingLevels",
          "input",
          "cost",
        ],
        "A custom model",
      );
      if (typeof value.reasoning !== "boolean") {
        throw new InvalidClientCommand("reasoning must be a boolean");
      }
      const contextWindow = tokenCount(value.contextWindow, "contextWindow");
      const maxTokens = tokenCount(value.maxTokens, "maxTokens");
      const input = value.input ?? ["text"];
      if (
        !Array.isArray(input) ||
        !input.includes("text") ||
        !input.every((mode: unknown) => mode === "text" || mode === "image") ||
        new Set(input).size !== input.length
      ) {
        throw new InvalidClientCommand('input must be ["text"] or ["text", "image"]');
      }
      let levels: ModelThinkingLevel[] | undefined;
      if (value.supportedThinkingLevels !== undefined) {
        const given = value.supportedThinkingLevels;
        if (!Array.isArray(given) || given.length === 0 || !given.every(isThinkingLevel)) {
          throw new InvalidClientCommand("supportedThinkingLevels must list thinking levels");
        }
        levels = MODEL_THINKING_LEVELS.filter((level) => given.includes(level));
      }
      const cost = parseCost(value.cost);
      return {
        kind: "custom",
        provider: providerId(value.provider),
        id: modelId(value.id, "id"),
        name: settingText(value.name, "name", 120),
        ...(value.api === undefined ? {} : { api: providerApi(value.api) }),
        contextWindow,
        maxTokens,
        reasoning: value.reasoning,
        ...(levels === undefined ? {} : { supportedThinkingLevels: levels }),
        input: [...(input as ("text" | "image")[])],
        ...(cost === undefined ? {} : { cost }),
      };
    }
    case "override": {
      onlyKeys(
        value,
        ["kind", "provider", "modelId", "contextWindow", "maxTokens", "thinkingLevelMap"],
        "A model override",
      );
      const contextWindow = optionalTokenCount(value.contextWindow, "contextWindow");
      const maxTokens = optionalTokenCount(value.maxTokens, "maxTokens");
      const thinkingLevelMap = parseThinkingLevelMap(value.thinkingLevelMap);
      if (
        contextWindow === undefined &&
        maxTokens === undefined &&
        thinkingLevelMap === undefined
      ) {
        throw new InvalidClientCommand(
          "An override needs contextWindow, maxTokens or thinkingLevelMap",
        );
      }
      return {
        kind: "override",
        provider: providerId(value.provider),
        modelId: modelId(value.modelId, "modelId"),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
      };
    }
    default:
      throw new InvalidClientCommand('A model\'s kind must be "custom" or "override"');
  }
}

/** The whole configuration, as an agent publishes it or a document an older build wrote holds it. */
export function parseProviderConfig(value: unknown): ProviderConfig {
  if (!isRecord(value) || !Array.isArray(value.providers) || !Array.isArray(value.models)) {
    throw new InvalidClientCommand("The provider configuration is invalid");
  }
  return {
    providers: value.providers.map(parseProviderSetting),
    models: value.models.map(parseModelSetting),
  };
}

function parseOptionalOverride<T>(
  value: unknown,
  parse: (value: unknown) => T,
): T | null | undefined {
  return value === undefined || value === null ? value : parse(value);
}

function parseModelChoices(value: unknown): ModelChoice[] {
  if (!Array.isArray(value)) throw new Error("options.models is invalid");
  return value.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.name !== "string" ||
      typeof item.provider !== "string" ||
      typeof item.api !== "string" ||
      typeof item.reasoning !== "boolean" ||
      (item.source !== "builtin" && item.source !== "custom") ||
      !Array.isArray(item.supportedThinkingLevels) ||
      !item.supportedThinkingLevels.every(isThinkingLevel) ||
      !Array.isArray(item.input) ||
      !item.input.every((mode: unknown) => mode === "text" || mode === "image")
    ) {
      throw new Error("options.models is invalid");
    }
    return {
      id: item.id,
      name: item.name,
      provider: item.provider,
      api: item.api,
      reasoning: item.reasoning,
      source: item.source,
      supportedThinkingLevels: item.supportedThinkingLevels,
      input: item.input,
      contextWindow: finite(item.contextWindow, "contextWindow"),
      maxTokens: finite(item.maxTokens, "maxTokens"),
    };
  });
}

function parseModelOptions(value: Record<string, unknown>): ModelOptions {
  const compaction = parseCompaction(value.compaction);
  const { enabled, reserveTokens, keepRecentTokens, backgroundTokens } = compaction;
  if (
    enabled === undefined ||
    reserveTokens === undefined ||
    keepRecentTokens === undefined ||
    backgroundTokens === undefined
  ) {
    throw new Error("Options compaction defaults are incomplete");
  }
  return {
    ...(value.ownerProfile === undefined
      ? {}
      : { ownerProfile: readOwnerProfile(value.ownerProfile) }),
    models: parseModelChoices(value.models),
    profiles: parseChoices(value.profiles, "options.profiles"),
    providers: parseModelProviders(value.providers),
    tools: parseChoices(value.tools, "options.tools"),
    defaultModel: parseModelRef(value.defaultModel),
    defaultThinkingLevel: parseThinkingLevel(value.defaultThinkingLevel),
    compaction: { enabled, reserveTokens, keepRecentTokens, backgroundTokens },
    ...(value.builtinProviders === undefined
      ? {}
      : {
          builtinProviders: parseModelProviders(value.builtinProviders, "options.builtinProviders"),
        }),
    ...(value.disabledCustomProviders === undefined
      ? {}
      : {
          disabledCustomProviders: parseModelProviders(
            value.disabledCustomProviders,
            "options.disabledCustomProviders",
          ),
        }),
    ...(value.providerConfig === undefined
      ? {}
      : { providerConfig: parseProviderConfig(value.providerConfig) }),
    ...(typeof value.modelsError === "string" ? { modelsError: value.modelsError } : {}),
  };
}

const parseOptions = (value: unknown): Options => {
  if (!isRecord(value)) throw new Error("Options are invalid");
  if (typeof value.defaultModel !== "string") return parseModelOptions(value);
  return {
    models: parseChoices(value.models, "options.models"),
    profiles: parseChoices(value.profiles, "options.profiles"),
    defaultModel: value.defaultModel,
    ...(typeof value.modelsError === "string" ? { modelsError: value.modelsError } : {}),
  };
};

const finite = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} is invalid`);
  return value;
};

const parseUsageWindow = (value: unknown): UsageWindow => {
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.limited !== "boolean") {
    throw new Error("Usage window is invalid");
  }
  return {
    name: value.name,
    percent: finite(value.percent, "usage window percent"),
    limited: value.limited,
    resetsAt: finite(value.resetsAt, "usage window reset"),
  };
};

const parseProviderUsage = (value: unknown): ProviderUsage => {
  if (!isRecord(value) || typeof value.provider !== "string" || typeof value.label !== "string") {
    throw new Error("Provider usage is invalid");
  }
  if (value.status === "ok" && Array.isArray(value.windows)) {
    return {
      provider: value.provider,
      label: value.label,
      status: "ok",
      windows: value.windows.map(parseUsageWindow),
    };
  }
  if (value.status === "unavailable" && typeof value.reason === "string") {
    return {
      provider: value.provider,
      label: value.label,
      status: "unavailable",
      reason: value.reason,
    };
  }
  throw new Error("Provider usage is invalid");
};

const HOLD_REASONS: ReadonlySet<unknown> = new Set<HoldReason>([
  "paused",
  "spend-cap",
  "provider-limit",
]);

const parseHoldReason = (value: unknown): HoldReason => {
  if (!HOLD_REASONS.has(value)) throw new Error("Hold reason is invalid");
  return value as HoldReason;
};

const parseProviderLimitNotice = (value: unknown): ProviderLimitNotice => {
  if (
    !isRecord(value) ||
    typeof value.provider !== "string" ||
    typeof value.label !== "string" ||
    typeof value.text !== "string"
  ) {
    throw new Error("Provider limit is invalid");
  }
  return {
    provider: value.provider,
    label: value.label,
    text: value.text,
    ...(value.resetAt === undefined
      ? {}
      : { resetAt: finite(value.resetAt, "provider limit resetAt") }),
  };
};

const parseLimitNotices = (value: unknown): readonly ProviderLimitNotice[] => {
  if (!Array.isArray(value)) throw new Error("Provider limits are invalid");
  return value.map(parseProviderLimitNotice);
};

export const parseSessionHolds = (value: unknown): SessionHolds => {
  if (!isRecord(value)) throw new Error("Session holds are invalid");
  return {
    ...(value.held === undefined ? {} : { held: parseHoldReason(value.held) }),
    ...(value.limits === undefined ? {} : { limits: parseLimitNotices(value.limits) }),
  };
};

/** A count: a finite number, 0 or more. */
const count = (value: unknown, name: string): number => {
  const number = finite(value, name);
  if (number < 0) throw new Error(`${name} is invalid`);
  return number;
};

const parseUsageCounters = (value: Record<string, unknown>, name: string): UsageCounters => ({
  input: count(value.input, `${name} input`),
  output: count(value.output, `${name} output`),
  cacheRead: count(value.cacheRead, `${name} cacheRead`),
  cacheWrite: count(value.cacheWrite, `${name} cacheWrite`),
  ...(value.cacheWrite1h === undefined
    ? {}
    : { cacheWrite1h: count(value.cacheWrite1h, `${name} cacheWrite1h`) }),
  ...(value.reasoning === undefined
    ? {}
    : { reasoning: count(value.reasoning, `${name} reasoning`) }),
  totalTokens: count(value.totalTokens, `${name} totalTokens`),
  cost: count(value.cost, `${name} cost`),
});

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value !== "";

const parseModelUsageRow = (value: unknown): ModelUsageRow => {
  if (!isRecord(value) || typeof value.provider !== "string" || !nonEmpty(value.modelId)) {
    throw new Error("Model usage is invalid");
  }
  return {
    provider: value.provider,
    modelId: value.modelId,
    ...parseUsageCounters(value, "model usage"),
    ...(value.unpriced === true ? { unpriced: true } : {}),
  };
};

const parseToolUsageRow = (value: unknown): ToolUsageRow => {
  if (!isRecord(value) || !nonEmpty(value.tool)) throw new Error("Tool usage is invalid");
  return { tool: value.tool, ...parseUsageCounters(value, "tool usage") };
};

export const parseUsageReadout = (value: unknown): UsageReadout => {
  if (
    !isRecord(value) ||
    typeof value.day !== "string" ||
    (value.timeZone !== undefined &&
      (typeof value.timeZone !== "string" || value.timeZone.trim() === "")) ||
    !isRecord(value.runs) ||
    !Array.isArray(value.providers) ||
    (value.models !== undefined && !Array.isArray(value.models)) ||
    (value.tools !== undefined && !Array.isArray(value.tools))
  ) {
    throw new Error("Usage readout is invalid");
  }
  return {
    day: value.day,
    ...(value.timeZone === undefined ? {} : { timeZone: value.timeZone }),
    spent: finite(value.spent, "usage spent"),
    ...(value.cap === undefined ? {} : { cap: finite(value.cap, "usage cap") }),
    ...(value.capDefault === undefined
      ? {}
      : {
          capDefault:
            value.capDefault === null ? null : finite(value.capDefault, "usage default cap"),
        }),
    ...(value.capCustom === true ? { capCustom: true } : {}),
    ...(value.held === undefined ? {} : { held: parseHoldReason(value.held) }),
    runs: {
      used: finite(value.runs.used, "usage runs used"),
      cap: finite(value.runs.cap, "usage runs cap"),
      ...(value.runs.defaultCap === undefined
        ? {}
        : { defaultCap: finite(value.runs.defaultCap, "usage runs default cap") }),
      ...(value.runs.custom === true ? { custom: true } : {}),
    },
    providers: value.providers.map(parseProviderUsage),
    ...(value.limits === undefined ? {} : { limits: parseLimitNotices(value.limits) }),
    // An older agent sends no breakdown: an empty table, not a failed read.
    models: value.models === undefined ? [] : value.models.map(parseModelUsageRow),
    ...(value.tools === undefined ? {} : { tools: value.tools.map(parseToolUsageRow) }),
  };
};

/**
 * One cap's change, by shape. An amount out of range is the agent's to refuse (`runCapProblem`, `spendCapProblem`): a
 * refusal here closes the connection.
 */
const parseCapChange = (value: unknown): NonNullable<DailyCapsChange["dailySpendCap"]> => {
  if (!isRecord(value)) throw new InvalidClientCommand("A cap change must be an object");
  switch (value.kind) {
    case "value":
      onlyKeys(value, ["kind", "value"], "A cap change");
      if (typeof value.value !== "number" || !Number.isFinite(value.value)) {
        throw new InvalidClientCommand("A cap must be a number");
      }
      return { kind: "value", value: value.value };
    case "off":
    case "default":
      onlyKeys(value, ["kind"], "A cap change");
      return { kind: value.kind };
    default:
      throw new InvalidClientCommand("A cap change must be a value, off or default");
  }
};

/** A look in a command: one that doesn't read is a bad frame. */
const commandLook = (value: unknown): BotLook => {
  try {
    return parseBotLook(value);
  } catch (error) {
    throw new InvalidClientCommand(error instanceof Error ? error.message : "look is invalid");
  }
};

const commandTypes = new Set<ClientCommandType>([
  "conversation.open",
  "conversation.entries",
  "bot.create",
  "chat.create",
  "bot.bind",
  "bot.rename",
  "bot.archive",
  "bot.restore",
  "bot.mark",
  "conversation.fork",
  "prompt.submit",
  "prompt.placement",
  "conversation.stop",
  "worker.stop",
  "queued.steer",
  "options.list",
  "settings.update",
  "provider.save",
  "provider.delete",
  "model.save",
  "model.delete",
  "usage.read",
  "usage.caps.update",
  "conversation.configure",
  "diag.subscribe",
  "diag.unsubscribe",
  "approval.decide",
  "history.search",
]);

const isCommandType = (value: string): value is ClientCommandType =>
  commandTypes.has(value as ClientCommandType);

const requireError = (value: unknown): { readonly code: string; readonly message: string } => {
  if (!isRecord(value) || typeof value.code !== "string" || typeof value.message !== "string") {
    throw new Error("Server error payload is invalid");
  }
  return { code: value.code, message: value.message };
};

const TASK_OUTCOMES = new Set(["completed", "failed", "aborted", "orphaned", "faulted"]);
const BLOCKED_REASONS = new Set<BlockedReason>([
  "missing_task",
  "task_too_old",
  "migration_failed",
]);

const optionalBlockedReason = (value: unknown): BlockedReason | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !BLOCKED_REASONS.has(value as BlockedReason)) {
    throw new Error("Activity task blocked reason is invalid");
  }
  return value as BlockedReason;
};

const taskGraphState = (value: unknown): TaskGraphState => {
  if (!isRecord(value) || typeof value.status !== "string") {
    throw new Error("Activity task state is invalid");
  }
  if (value.status === "pending" || value.status === "running") {
    if (typeof value.phase !== "string") throw new Error("Activity task phase is invalid");
    return { status: value.status, phase: value.phase };
  }
  if (value.status === "sleeping") {
    if (typeof value.phase !== "string" || !Number.isFinite(value.until)) {
      throw new Error("Activity sleeping task state is invalid");
    }
    return { status: value.status, phase: value.phase, until: value.until as number };
  }
  if (value.status === "waiting") {
    if (
      typeof value.phase !== "string" ||
      !Array.isArray(value.on) ||
      (value.policy !== "failFast" && value.policy !== "allSettled")
    ) {
      throw new Error("Activity waiting task state is invalid");
    }
    return {
      status: value.status,
      phase: value.phase,
      on: value.on.map((id) => requireId(id, "activity.task.state.on")) as unknown as Extract<
        TaskGraphState,
        { status: "waiting" }
      >["on"],
      policy: value.policy,
    };
  }
  if (value.status === "completing") {
    if (typeof value.outcome !== "string" || !TASK_OUTCOMES.has(value.outcome)) {
      throw new Error("Activity completing task outcome is invalid");
    }
    return {
      status: value.status,
      outcome: value.outcome as Extract<TaskGraphState, { status: "completing" }>["outcome"],
    };
  }
  throw new Error("Activity task status is invalid");
};

const parseTaskGraph = (value: unknown): TaskGraph => {
  if (!isRecord(value) || !isRecord(value.tasks)) throw new Error("Activity graph is invalid");
  const tasks: Record<string, TaskGraphNode> = {};
  for (const [key, candidate] of Object.entries(value.tasks)) {
    if (
      !isRecord(candidate) ||
      typeof candidate.kind !== "string" ||
      typeof candidate.background !== "boolean" ||
      typeof candidate.abortRequested !== "boolean" ||
      !Array.isArray(candidate.conversations)
    ) {
      throw new Error("Activity task is invalid");
    }
    const id = requireId(candidate.id, "activity.task.id");
    if (key !== String(id)) throw new Error("Activity task key does not match its id");
    const owner = optionalId(candidate.owner, "activity.task.owner");
    const blocked = optionalBlockedReason(candidate.blocked);
    tasks[key] = {
      id: id as TaskGraphNode["id"],
      kind: candidate.kind,
      conversationId: requireId(
        candidate.conversationId,
        "activity.task.conversationId",
      ) as TaskGraphNode["conversationId"],
      ...(owner === undefined ? {} : { owner: owner as NonNullable<TaskGraphNode["owner"]> }),
      background: candidate.background,
      abortRequested: candidate.abortRequested,
      state: taskGraphState(candidate.state),
      ...(blocked === undefined ? {} : { blocked }),
      conversations: candidate.conversations.map((conversationId) =>
        requireId(conversationId, "activity.task.conversations"),
      ) as unknown as TaskGraphNode["conversations"],
    };
  }
  return { tasks };
};

const parseConversationSummary = (value: unknown): ConversationSummary => {
  if (!isRecord(value)) throw new Error("Conversation summary is invalid");
  const summary: { -readonly [K in keyof ConversationSummary]: ConversationSummary[K] } = {
    id: requireId(value.id, "conversation.id"),
  };
  if (value.parent !== undefined) {
    if (!isRecord(value.parent)) throw new Error("Conversation parent is invalid");
    summary.parent = {
      conversationId: requireId(value.parent.conversationId, "conversation.parent.conversationId"),
      at: requireId(value.parent.at, "conversation.parent.at"),
    };
  }
  if (value.owner !== undefined) {
    if (!isRecord(value.owner)) throw new Error("Conversation owner is invalid");
    summary.owner = {
      conversationId: requireId(value.owner.conversationId, "conversation.owner.conversationId"),
    };
  }
  if (typeof value.title === "string") summary.title = value.title;
  if (typeof value.profile === "string") summary.profile = value.profile;
  if (value.kind !== undefined) {
    if (typeof value.kind !== "string" || !BOT_KINDS.has(value.kind)) {
      throw new Error("Conversation kind is invalid");
    }
    summary.kind = value.kind as BotKind;
  }
  if (typeof value.name === "string") summary.name = value.name;
  if (typeof value.purpose === "string") summary.purpose = value.purpose;
  const personality = readBotPersonality(value.personality);
  if (personality !== undefined) summary.personality = personality;
  if (value.toolGroups !== undefined) {
    if (!Array.isArray(value.toolGroups) || !value.toolGroups.every(isToolGroupId)) {
      throw new Error("Conversation toolGroups are invalid");
    }
    summary.toolGroups = [...new Set(value.toolGroups)].sort();
  }
  if (value.bot !== undefined) summary.bot = requireId(value.bot, "conversation.bot");
  if (value.archivedAt !== undefined) {
    summary.archivedAt = finite(value.archivedAt, "conversation.archivedAt");
  }
  if (value.latestEntryId !== undefined) {
    summary.latestEntryId = requireId(value.latestEntryId, "conversation.latestEntryId");
  }
  return summary;
};

const LEVEL_SET: ReadonlySet<string> = new Set(DIAG_LEVELS);
const OUTCOME_SET: ReadonlySet<string> = new Set(DIAG_OUTCOMES);
const HOLD_SET: ReadonlySet<string> = new Set(DIAG_HOLDS);
const RUN_OUTCOME_SET: ReadonlySet<string> = new Set(PROACTIVE_OUTCOMES);

const optionalFinite = (value: unknown, name: string): number | undefined =>
  value === undefined ? undefined : finite(value, name);

const optionalString = (value: unknown, name: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${name} is invalid`);
  return value;
};

/** One diagnostic event off the wire (or the admin API): every field checked, `detail` flat. */
export const parseDiagEvent = (value: unknown): DiagEvent => {
  if (
    !isRecord(value) ||
    typeof value.level !== "string" ||
    !LEVEL_SET.has(value.level) ||
    typeof value.outcome !== "string" ||
    !OUTCOME_SET.has(value.outcome) ||
    typeof value.source !== "string" ||
    typeof value.kind !== "string" ||
    typeof value.summary !== "string"
  ) {
    throw new Error("Diagnostic event is invalid");
  }
  let detail: Record<string, string | number | boolean> | undefined;
  if (value.detail !== undefined) {
    if (!isRecord(value.detail)) throw new Error("Diagnostic event detail is invalid");
    detail = {};
    for (const [key, item] of Object.entries(value.detail)) {
      if (
        typeof item !== "string" &&
        typeof item !== "boolean" &&
        !(typeof item === "number" && Number.isFinite(item))
      ) {
        throw new Error("Diagnostic event detail is invalid");
      }
      detail[key] = item;
    }
  }
  const reqId = optionalString(value.reqId, "diagnostic event reqId");
  const taskId = optionalString(value.taskId, "diagnostic event taskId");
  const convId = optionalId(value.convId, "diagnostic event convId");
  const durationMs = optionalFinite(value.durationMs, "diagnostic event durationMs");
  return {
    id: requireId(value.id, "diagnostic event id"),
    ts: finite(value.ts, "diagnostic event ts"),
    level: value.level as DiagLevel,
    source: value.source,
    kind: value.kind,
    outcome: value.outcome as DiagOutcome,
    summary: value.summary,
    ...(reqId === undefined ? {} : { reqId }),
    ...(convId === undefined ? {} : { convId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(detail === undefined ? {} : { detail }),
  };
};

export const parseDiagHealth = (value: unknown): DiagHealth => {
  if (
    !isRecord(value) ||
    (value.state !== "open" && value.state !== "refused" && value.state !== "maintenance") ||
    (value.held !== undefined && (typeof value.held !== "string" || !HOLD_SET.has(value.held)))
  ) {
    throw new Error("Diagnostic health is invalid");
  }
  let lastProactiveRun: DiagHealth["lastProactiveRun"];
  if (value.lastProactiveRun !== undefined) {
    const run = value.lastProactiveRun;
    if (!isRecord(run) || typeof run.outcome !== "string" || !RUN_OUTCOME_SET.has(run.outcome)) {
      throw new Error("Diagnostic health last run is invalid");
    }
    lastProactiveRun = {
      at: finite(run.at, "diagnostic health last run at"),
      outcome: run.outcome as NonNullable<DiagHealth["lastProactiveRun"]>["outcome"],
    };
  }
  const reason = optionalString(value.reason, "diagnostic health reason");
  const alarmAt = optionalFinite(value.alarmAt, "diagnostic health alarmAt");
  const alarmLostAt = optionalFinite(value.alarmLostAt, "diagnostic health alarmLostAt");
  const heldUntil = optionalFinite(value.heldUntil, "diagnostic health heldUntil");
  return {
    state: value.state,
    ...(reason === undefined ? {} : { reason }),
    ...(alarmAt === undefined ? {} : { alarmAt }),
    ...(alarmLostAt === undefined ? {} : { alarmLostAt }),
    ...(value.held === undefined ? {} : { held: value.held as NonNullable<DiagHealth["held"]> }),
    ...(heldUntil === undefined ? {} : { heldUntil }),
    overdueSchedules: finite(value.overdueSchedules, "diagnostic health overdueSchedules"),
    ...(lastProactiveRun === undefined ? {} : { lastProactiveRun }),
  };
};

export const parseDiagSnapshot = (value: unknown): DiagSnapshot => {
  if (!isRecord(value) || !Array.isArray(value.events)) {
    throw new Error("Diagnostic snapshot is invalid");
  }
  return { events: value.events.map(parseDiagEvent), health: parseDiagHealth(value.health) };
};

export const isApprovalId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_APPROVAL_ID_CHARACTERS && /^\d+$/.test(value);

const isMethodList = (value: unknown): value is HttpMethod[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((method): method is HttpMethod => HTTP_METHODS.includes(method));

/** A card a bot asked for (MIPI-117): `kind` tells a missing secret from a missing site login. */
function parseSecretRequest(value: unknown): SecretRequest {
  if (!isRecord(value)) throw new Error("Secret request is invalid");
  switch (value.kind) {
    // An agent built before login cards (MIPI-116) sends a secret request with no `kind` (MIPI-117 review).
    case undefined:
    case "secret":
      return parseMissingSecretRequest(value);
    case "login":
      return parseLoginRequest(value);
    default:
      throw new Error("Secret request is invalid");
  }
}

/** A login card's request as `loginRequest` carries it (MIPI-117 review). */
function parseWireLoginRequest(value: unknown): LoginRequest {
  if (!isRecord(value) || value.kind !== "login") throw new Error("Login request is invalid");
  return parseLoginRequest(value);
}

function parseLoginRequest(value: Record<string, unknown>): LoginRequest {
  if (
    typeof value.purpose !== "string" ||
    typeof value.site !== "string" ||
    !isMethodList(value.methods) ||
    (value.name !== undefined && typeof value.name !== "string") ||
    (value.readPaths !== undefined && !isReadPathList(value.readPaths)) ||
    typeof value.untrustedRun !== "boolean" ||
    typeof value.notFromOwner !== "boolean"
  ) {
    throw new Error("Login request is invalid");
  }
  return {
    kind: "login",
    purpose: value.purpose,
    botId: requireId(value.botId, "approval.secretRequest.botId"),
    site: value.site,
    methods: value.methods,
    ...(value.name === undefined ? {} : { name: value.name }),
    ...(value.readPaths === undefined ? {} : { readPaths: value.readPaths }),
    untrustedRun: value.untrustedRun,
    notFromOwner: value.notFromOwner,
  };
}

/** A login card's read paths as the wire carries them (MIPI-119): the agent checked their grammar before asking. */
function isReadPathList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_READ_PATHS &&
    value.every((path) => typeof path === "string" && path.startsWith("/") && path.length <= 2048)
  );
}

function parseMissingSecretRequest(value: Record<string, unknown>): MissingSecretRequest {
  const inject = value.inject;
  let injection;
  if (inject !== undefined) {
    if (
      !isRecord(inject) ||
      typeof inject.header !== "string" ||
      typeof inject.template !== "string"
    ) {
      throw new Error("Secret request injection is invalid");
    }
    injection = { header: inject.header, template: inject.template };
  }
  if (
    typeof value.purpose !== "string" ||
    typeof value.host !== "string" ||
    !isMethodList(value.methods) ||
    (value.paths !== undefined &&
      (!Array.isArray(value.paths) ||
        value.paths.length === 0 ||
        !value.paths.every((path): path is string => typeof path === "string"))) ||
    (value.port !== undefined &&
      (typeof value.port !== "number" ||
        !Number.isSafeInteger(value.port) ||
        value.port < 1 ||
        value.port > 65535)) ||
    (value.name !== undefined && typeof value.name !== "string") ||
    value.readOnly !== value.methods.every((method) => method === "GET" || method === "HEAD") ||
    (value.untrustedRun !== undefined && typeof value.untrustedRun !== "boolean") ||
    (value.notFromOwner !== undefined && typeof value.notFromOwner !== "boolean")
  ) {
    throw new Error("Secret request is invalid");
  }
  return {
    kind: "secret",
    purpose: value.purpose,
    botId: requireId(value.botId, "approval.secretRequest.botId"),
    host: value.host,
    methods: value.methods,
    readOnly: value.readOnly,
    ...(value.port === undefined ? {} : { port: value.port }),
    ...(value.paths === undefined ? {} : { paths: value.paths }),
    ...(value.name === undefined ? {} : { name: value.name }),
    ...(injection === undefined ? {} : { inject: injection }),
    // An agent built before MIPI-116 sends neither: unknown counts as true, so the card warns (fails closed), as
    // `describeMissingSecret` does (MIPI-116 review).
    untrustedRun: value.untrustedRun ?? true,
    notFromOwner: value.notFromOwner ?? true,
  };
}

/**
 * A browser card's request (MIPI-118 PR 3c), read forgivingly: one this client doesn't understand (a newer agent's
 * kind, a malformed field) is dropped and the card shows as a plain approval, never failing the whole list.
 */
function parseBrowserRequest(value: unknown): BrowserRequest | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case "takeover":
      return typeof value.site === "string" &&
        // A host with its port: 253 for the name, 6 for ":65535".
        value.site.length <= 259 &&
        typeof value.reason === "string" &&
        value.reason.length <= 600
        ? { kind: "takeover", site: value.site, reason: value.reason }
        : undefined;
    case "enable":
      return typeof value.backendId === "string" &&
        typeof value.backendLabel === "string" &&
        typeof value.hoursPerMonth === "number" &&
        Number.isFinite(value.hoursPerMonth) &&
        (value.lockedFrom === undefined ||
          (typeof value.lockedFrom === "string" && value.lockedFrom.length <= 1000))
        ? {
            kind: "enable",
            backendId: value.backendId,
            backendLabel: value.backendLabel,
            hoursPerMonth: value.hoursPerMonth,
            ...(value.lockedFrom === undefined ? {} : { lockedFrom: value.lockedFrom }),
          }
        : undefined;
    default:
      return undefined;
  }
}

const isChoiceId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9-]{1,40}$/.test(value);

/** A card's options, read forgivingly as `parseBrowserRequest` is: one this client can't read approves with the default. */
function parseApprovalChoice(value: unknown): ApprovalChoice | undefined {
  if (!isRecord(value) || typeof value.label !== "string" || !Array.isArray(value.options)) {
    return undefined;
  }
  const options = value.options.flatMap((option: unknown) =>
    isRecord(option) && isChoiceId(option.id) && typeof option.label === "string"
      ? [{ id: option.id, label: option.label }]
      : [],
  );
  return options.length === 0 || options.length !== value.options.length
    ? undefined
    : { label: value.label, options };
}

const choiceField = (value: unknown): { choice?: ApprovalChoice } => {
  const choice = parseApprovalChoice(value);
  return choice === undefined ? {} : { choice };
};

const parseApprovalSummary = (value: unknown): ApprovalSummary => {
  if (
    !isRecord(value) ||
    !isApprovalId(value.id) ||
    typeof value.tool !== "string" ||
    typeof value.summary !== "string" ||
    typeof value.reason !== "string" ||
    typeof value.arguments !== "string" ||
    value.arguments.length > MAX_APPROVAL_ARGUMENTS_CHARACTERS ||
    (value.expiresAt !== undefined && !Number.isFinite(value.expiresAt))
  ) {
    throw new Error("Approval summary is invalid");
  }
  return {
    id: value.id,
    conversationId: requireId(value.conversationId, "approval.conversationId"),
    tool: value.tool,
    summary: value.summary,
    reason: value.reason,
    // Additive (MIPI-154): a code this build can't read is left out, never a reason to drop the list.
    ...(typeof value.reasonCode === "string" && APPROVAL_REASON_CODE.test(value.reasonCode)
      ? { reasonCode: value.reasonCode }
      : {}),
    arguments: value.arguments,
    ...(value.secretRequest === undefined
      ? value.loginRequest === undefined
        ? {}
        : { secretRequest: parseWireLoginRequest(value.loginRequest) }
      : { secretRequest: parseSecretRequest(value.secretRequest) }),
    ...browserRequestField(value.browserRequest),
    ...choiceField(value.choice),
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt as number }),
  };
};

/** An activity a newer agent added reads as plain work: never a reason to drop the list. */
const parseWorkerActivity = (value: unknown): WorkerActivity => {
  if (!isRecord(value)) throw new Error("Worker activity is invalid");
  switch (value.kind) {
    case "queued":
    case "approval":
    case "stopping":
      return { kind: value.kind };
    case "tools":
      if (!Array.isArray(value.names) || !value.names.every((name) => typeof name === "string")) {
        throw new Error("Worker activity is invalid");
      }
      return { kind: "tools", names: value.names as string[] };
    default:
      return { kind: "thinking" };
  }
};

const parseWorkerSummary = (value: unknown): WorkerSummary => {
  if (!isRecord(value) || typeof value.task !== "string") {
    throw new Error("Worker summary is invalid");
  }
  return {
    conversationId: requireId(value.conversationId, "worker.conversationId"),
    parentId: requireId(value.parentId, "worker.parentId"),
    task: value.task,
    more: naturalOf(value.more, "worker.more"),
    activity: parseWorkerActivity(value.activity),
    ...planField(value.plan),
  };
};

/** A plan this build can't read is left out, never a reason to drop the list it came with. */
const parsePlan = (value: unknown): PlanSummary | undefined => {
  if (!isRecord(value) || !Array.isArray(value.entries)) return undefined;
  if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return undefined;
  const entries: PlanStep[] = [];
  for (const entry of value.entries as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.content !== "string") {
      return undefined;
    }
    const status = PLAN_STEP_STATUSES.find((known) => known === entry.status);
    if (status === undefined) return undefined;
    entries.push({ id: entry.id, content: entry.content, status });
  }
  return entries.length === 0 ? undefined : { entries, updatedAt: value.updatedAt };
};

const planField = (value: unknown): { readonly plan?: PlanSummary } => {
  const plan = parsePlan(value);
  return plan === undefined ? {} : { plan };
};

const parsePlans = (value: unknown): readonly ConversationPlan[] =>
  !Array.isArray(value)
    ? []
    : value.flatMap((item: unknown) => {
        const plan = parsePlan(item);
        const id = isRecord(item) ? item.conversationId : undefined;
        return plan === undefined || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0
          ? []
          : [{ conversationId: id, ...plan }];
      });

const naturalOf = (value: unknown, label: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} is invalid`);
  }
  return value;
};

function parseSender(value: unknown): MessageSender {
  // As strict as the stored data it comes from (`messageOrigin`).
  if (!isMessageSender(value)) throw new Error("Search sender is invalid");
  const { name, conversationId } = value;
  return { name, ...(conversationId === undefined ? {} : { conversationId }) };
}

function parseHistoryHit(value: unknown): HistorySearchHit {
  if (!isRecord(value)) throw new Error("Search match is invalid");
  if (value.role !== "user" && value.role !== "assistant")
    throw new Error("Search role is invalid");
  if (typeof value.snippet !== "string") throw new Error("Search snippet is invalid");
  const matchStart = naturalOf(value.matchStart, "Search match start");
  const matchLength = naturalOf(value.matchLength, "Search match length");
  // A highlight outside its snippet would draw the wrong text: refused, as a newer agent's mistake.
  if (matchStart + matchLength > value.snippet.length)
    throw new Error("Search match is outside its snippet");
  if (
    value.timestamp !== undefined &&
    (typeof value.timestamp !== "number" || !Number.isFinite(value.timestamp))
  ) {
    throw new Error("Search timestamp is invalid");
  }
  return {
    conversationId: naturalOf(value.conversationId, "Search conversation"),
    entryId: naturalOf(value.entryId, "Search entry"),
    role: value.role,
    snippet: value.snippet,
    matchStart,
    matchLength,
    ...(value.sender === undefined ? {} : { sender: parseSender(value.sender) }),
    ...(value.timestamp === undefined ? {} : { timestamp: value.timestamp as number }),
  };
}

function parseHistorySearch(value: unknown): HistorySearchAnswer {
  if (
    !isRecord(value) ||
    typeof value.query !== "string" ||
    typeof value.includeArchived !== "boolean" ||
    typeof value.moreMatches !== "boolean" ||
    typeof value.scanLimitHit !== "boolean" ||
    !Array.isArray(value.matches)
  ) {
    throw new Error("Search answer is invalid");
  }
  return {
    query: value.query,
    includeArchived: value.includeArchived,
    matches: value.matches.map(parseHistoryHit),
    moreMatches: value.moreMatches,
    scanLimitHit: value.scanLimitHit,
  };
}

const browserRequestField = (value: unknown): { browserRequest?: BrowserRequest } => {
  const browserRequest = value === undefined ? undefined : parseBrowserRequest(value);
  return browserRequest === undefined ? {} : { browserRequest };
};

export function parseClientCommand(message: string): ClientCommand {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch (error) {
    if (message.length > MAX_CLIENT_FRAME_CHARACTERS)
      throw new OversizedFrame("Command frame exceeds the size limit");
    throw new InvalidClientCommand("Message must contain valid JSON", { cause: error });
  }
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new InvalidClientCommand("Message must be a command object");
  }

  if (
    message.length > MAX_IMAGE_FRAME_CHARACTERS ||
    (message.length > MAX_CLIENT_FRAME_CHARACTERS &&
      (value.type !== "prompt.submit" || value.images === undefined))
  )
    throw new OversizedFrame("Command frame exceeds the size limit");
  if (value.type === "presence.visible") {
    if (typeof value.visible !== "boolean") {
      throw new InvalidClientCommand("visible must be a boolean");
    }
    return { type: value.type, visible: value.visible };
  }

  if (value.type === "presence.typing") {
    if (typeof value.typing !== "boolean") {
      throw new InvalidClientCommand("typing must be a boolean");
    }
    return {
      type: value.type,
      conversationId: requireId(value.conversationId, "conversationId"),
      typing: value.typing,
    };
  }

  const requestId = requireRequestId(value.requestId);
  // A page from before side chats (MIPI-136) asks for a cobot under a bot: say why, so the owner reloads.
  if (value.type === "cobot.create") {
    throw new InvalidClientCommand(
      "This page is out of date: side chats no longer belong to a bot. Reload the page to start one.",
    );
  }
  if (!isCommandType(value.type)) {
    throw new InvalidClientCommand(`Unknown command type: ${value.type}`);
  }
  switch (value.type) {
    case "conversation.open": {
      const from = optionalId(value.from, "from");
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        ...(from === undefined ? {} : { from }),
      };
    }
    case "bot.create": {
      const profile = optionalChoiceId(value.profile, "profile");
      if (profile === undefined) throw new InvalidClientCommand("profile is required");
      return {
        type: value.type,
        requestId,
        name: botText(value.name, "name", MAX_BOT_NAME_CHARACTERS),
        purpose: botText(value.purpose, "purpose", MAX_BOT_PURPOSE_CHARACTERS),
        profile,
        ...(value.look === undefined ? {} : { look: commandLook(value.look) }),
      };
    }
    case "chat.create":
      return {
        type: value.type,
        requestId,
        name: botText(value.name, "name", MAX_BOT_NAME_CHARACTERS),
      };
    case "bot.rename":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        name: botText(value.name, "name", MAX_BOT_NAME_CHARACTERS),
      };
    case "bot.bind":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        channel: botText(value.channel, "channel", 128),
      };
    case "bot.archive":
    case "bot.restore":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
      };
    case "bot.mark":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        look: value.look === null ? null : commandLook(value.look),
      };
    case "conversation.fork":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        entryId: requireId(value.entryId, "entryId"),
      };
    case "prompt.placement":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        originalRequestId: requireRequestId(value.originalRequestId),
      };
    case "prompt.submit": {
      let images: Attachment[] | undefined;
      if (value.images !== undefined) {
        if (!Array.isArray(value.images) || !value.images.length || value.images.length > MAX_FILES)
          throw new InvalidAttachments(requestId, "Send one to four images.");
        let bytes = 0,
          chars = 0;
        images = value.images.map((part: unknown) => {
          if (
            !isRecord(part) ||
            typeof part.data !== "string" ||
            typeof part.mimeType !== "string" ||
            !/^image\/(png|jpeg|webp|bmp|gif)$/.test(part.mimeType)
          )
            throw new InvalidAttachments(requestId, "Invalid image attachment");
          bytes += decodedLength(part.data);
          chars += part.data.length;
          if (bytes > MAX_UPLOAD)
            throw new InvalidAttachments(requestId, "Images must total at most 2 MiB.");
          return { data: part.data, mimeType: part.mimeType };
        });
        if (message.length - chars > MAX_CLIENT_FRAME_CHARACTERS + 4096)
          throw new OversizedFrame("Image envelope too large");
      }
      if (typeof value.content !== "string" || (!images && value.content.trim().length === 0)) {
        throw new InvalidClientCommand("content must contain text");
      }
      if (value.content.length > MAX_PROMPT_CHARACTERS) {
        throw new InvalidClientCommand(`content cannot exceed ${MAX_PROMPT_CHARACTERS} characters`);
      }
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        content: value.content,
        ...(images ? { images } : {}),
        ...(value.mode === undefined ? {} : { mode: requirePromptMode(value.mode) }),
      };
    }
    case "conversation.stop":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
      };
    case "worker.stop":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        parentId: requireId(value.parentId, "parentId"),
      };
    case "queued.steer":
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        submissionId: requireId(value.submissionId, "submissionId"),
      };
    case "options.list":
    case "usage.read":
    case "diag.unsubscribe":
      return { type: value.type, requestId };
    case "diag.subscribe": {
      const limit = value.limit;
      if (
        limit !== undefined &&
        (typeof limit !== "number" ||
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > MAX_DIAG_EVENTS)
      ) {
        throw new InvalidClientCommand(`limit must be an integer from 1 to ${MAX_DIAG_EVENTS}`);
      }
      const after = optionalCommandId(value.after, "after");
      return {
        type: value.type,
        requestId,
        ...(limit === undefined ? {} : { limit }),
        ...(after === undefined ? {} : { after }),
      };
    }
    case "usage.caps.update": {
      onlyKeys(value, ["type", "requestId", "dailyRunCap", "dailySpendCap"], value.type);
      const run = value.dailyRunCap === undefined ? undefined : parseCapChange(value.dailyRunCap);
      const spend =
        value.dailySpendCap === undefined ? undefined : parseCapChange(value.dailySpendCap);
      if (run === undefined && spend === undefined) {
        throw new InvalidClientCommand("usage.caps.update needs at least one cap");
      }
      if (run?.kind === "off") {
        throw new InvalidClientCommand("dailyRunCap can't be off; 0 pauses");
      }
      return {
        type: value.type,
        requestId,
        ...(run === undefined ? {} : { dailyRunCap: run }),
        ...(spend === undefined ? {} : { dailySpendCap: spend }),
      };
    }
    case "settings.update": {
      const ownerProfile =
        value.ownerProfile === undefined ? undefined : parseOwnerProfile(value.ownerProfile);
      if (ownerProfile !== undefined && isReservedName(ownerProfile.ownerName)) {
        throw new InvalidClientCommand("MiPi uses that name for another sender. Choose another.");
      }
      const defaultModel = parseOptionalOverride(value.defaultModel, parseModelRef);
      const defaultThinkingLevel = parseOptionalOverride(
        value.defaultThinkingLevel,
        parseThinkingLevel,
      );
      const compaction = parseOptionalOverride(value.compaction, parseCompaction);
      if (
        ownerProfile === undefined &&
        defaultModel === undefined &&
        defaultThinkingLevel === undefined &&
        compaction === undefined
      ) {
        throw new InvalidClientCommand("settings.update needs at least one setting");
      }
      return {
        type: value.type,
        requestId,
        ...(ownerProfile === undefined ? {} : { ownerProfile }),
        ...(defaultModel === undefined ? {} : { defaultModel }),
        ...(defaultThinkingLevel === undefined ? {} : { defaultThinkingLevel }),
        ...(compaction === undefined ? {} : { compaction }),
      };
    }
    case "provider.save": {
      // A key beside the setting is refused like one inside it, never dropped.
      refuseSecretFields(value, "A command");
      onlyKeys(value, ["type", "requestId", "provider", "expectedProvider"], "provider.save");
      const expected = value.expectedProvider;
      return {
        type: value.type,
        requestId,
        provider: parseProviderSetting(value.provider),
        ...(expected === undefined
          ? {}
          : { expectedProvider: expected === null ? null : parseProviderSetting(expected) }),
      };
    }
    case "provider.delete":
      // A key beside the setting is refused like one inside it, never dropped.
      refuseSecretFields(value, "A command");
      onlyKeys(value, ["type", "requestId", "providerId"], "provider.delete");
      return {
        type: value.type,
        requestId,
        providerId: providerId(value.providerId, "providerId"),
      };
    case "model.save":
      // A key beside the setting is refused like one inside it, never dropped.
      refuseSecretFields(value, "A command");
      onlyKeys(value, ["type", "requestId", "model"], "model.save");
      return { type: value.type, requestId, model: parseModelSetting(value.model) };
    case "model.delete":
      // A key beside the setting is refused like one inside it, never dropped.
      refuseSecretFields(value, "A command");
      onlyKeys(value, ["type", "requestId", "provider", "modelId"], "model.delete");
      return {
        type: value.type,
        requestId,
        provider: providerId(value.provider),
        modelId: modelId(value.modelId, "modelId"),
      };
    case "conversation.configure": {
      const model =
        typeof value.model === "string"
          ? optionalChoiceId(value.model, "model")
          : parseOptionalOverride(value.model, parseModelRef);
      const thinkingLevel = parseOptionalOverride(value.thinkingLevel, parseThinkingLevel);
      const compaction = parseOptionalOverride(value.compaction, parseCompaction);
      const profile = value.profile === null ? null : optionalChoiceId(value.profile, "profile");
      const personality = parseOptionalOverride(value.personality, parseBotPersonality);
      const toolGroups =
        value.toolGroups === undefined ? undefined : parseToolGroups(value.toolGroups);
      if (
        model === undefined &&
        thinkingLevel === undefined &&
        compaction === undefined &&
        profile === undefined &&
        personality === undefined &&
        toolGroups === undefined
      ) {
        throw new InvalidClientCommand("conversation.configure needs at least one setting");
      }
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        ...(model === undefined ? {} : { model }),
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        ...(compaction === undefined ? {} : { compaction }),
        ...(profile === undefined ? {} : { profile }),
        ...(personality === undefined ? {} : { personality }),
        ...(toolGroups === undefined ? {} : { toolGroups }),
      };
    }
    case "approval.decide": {
      const approvalId = value.approvalId;
      if (!isApprovalId(approvalId)) {
        throw new InvalidClientCommand("approvalId must be an approval's id");
      }
      if (value.decision !== "approve" && value.decision !== "deny") {
        throw new InvalidClientCommand("decision must be approve or deny");
      }
      let note: string | undefined;
      if (value.note !== undefined) {
        if (typeof value.note !== "string") throw new InvalidClientCommand("note must be text");
        if ([...value.note].length > MAX_APPROVAL_NOTE_CHARACTERS) {
          throw new InvalidClientCommand(
            `note cannot exceed ${MAX_APPROVAL_NOTE_CHARACTERS} characters`,
          );
        }
        if (value.note.trim().length > 0) note = value.note.trim();
      }
      if (value.choice !== undefined && !isChoiceId(value.choice)) {
        throw new InvalidClientCommand("choice must be one of the approval's options");
      }
      return {
        type: value.type,
        requestId,
        approvalId,
        decision: value.decision,
        ...(note === undefined ? {} : { note }),
        ...(value.choice === undefined ? {} : { choice: value.choice }),
      };
    }
    case "history.search": {
      if (typeof value.query !== "string") throw new InvalidClientCommand("query must be text");
      const query = value.query.trim();
      if (query.length === 0 || query.length > MAX_HISTORY_QUERY_CHARACTERS) {
        throw new InvalidClientCommand(
          `query must hold 1 to ${MAX_HISTORY_QUERY_CHARACTERS} characters`,
        );
      }
      // In Unicode mode a surrogate pair is one code point, outside this range: only a lone half matches.
      if (query.includes("\0") || /[\uD800-\uDFFF]/u.test(query)) {
        throw new InvalidClientCommand("query must be well-formed text without NUL characters");
      }
      if (value.includeArchived !== undefined && typeof value.includeArchived !== "boolean") {
        throw new InvalidClientCommand("includeArchived must be true or false");
      }
      return {
        type: value.type,
        requestId,
        query,
        ...(value.includeArchived === true ? { includeArchived: true } : {}),
      };
    }
    case "conversation.entries": {
      if (value.order !== "ascending" && value.order !== "descending") {
        throw new InvalidClientCommand("order must be ascending or descending");
      }
      if (
        typeof value.limit !== "number" ||
        !Number.isSafeInteger(value.limit) ||
        value.limit < 1 ||
        value.limit > MAX_ENTRY_PAGE
      ) {
        throw new InvalidClientCommand(`limit must be an integer from 1 to ${MAX_ENTRY_PAGE}`);
      }
      const minEntryId = optionalCommandId(value.minEntryId, "minEntryId");
      const maxEntryId = optionalCommandId(value.maxEntryId, "maxEntryId");
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        ...(minEntryId === undefined ? {} : { minEntryId }),
        ...(maxEntryId === undefined ? {} : { maxEntryId }),
        order: value.order,
        limit: value.limit,
      };
    }
    default: {
      const _: never = value.type;
      throw new InvalidClientCommand("Unknown command type");
    }
  }
}

/** Validate the application envelope. View payloads remain owned by pi-durable's typed protocol. */
export function parseServerEventEnvelope(message: string): ReceivedServerEvent {
  const value: unknown = JSON.parse(message);
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new Error("Server message is not an event object");
  }

  switch (value.type) {
    case "options.updated":
      if (!isRecord(value.options)) throw new Error("Options are invalid");
      return { type: value.type, options: parseModelOptions(value.options) };
    case "session.snapshot": {
      if (!isRecord(value.session) || !Array.isArray(value.session.conversations)) {
        throw new Error("Session snapshot payload is invalid");
      }
      const conversations = value.session.conversations.map(parseConversationSummary);
      const capabilities: unknown = value.session.capabilities;
      if (
        capabilities !== undefined &&
        (!Array.isArray(capabilities) || !capabilities.every((id) => typeof id === "string"))
      ) {
        throw new Error("Session snapshot capabilities are invalid");
      }
      return {
        type: value.type,
        session: {
          conversations,
          ...(value.session.activity === undefined
            ? {}
            : { activity: parseTaskGraph(value.session.activity) }),
          // An id this client doesn't know is kept: it simply maps to no panel.
          ...(capabilities === undefined
            ? {}
            : { capabilities: capabilityList(capabilities as string[]) }),
          // An older agent sends none: the door shows no hold, as before.
          ...(value.session.holds === undefined
            ? {}
            : { holds: parseSessionHolds(value.session.holds) }),
        },
      };
    }
    case "conversation.created":
      return { type: value.type, conversation: parseConversationSummary(value.conversation) };
    case "conversation.head":
      return {
        type: value.type,
        conversationId: requireId(value.conversationId, "conversationId"),
        latestEntryId: requireId(value.latestEntryId, "latestEntryId"),
      };
    case "session.activity":
      return { type: value.type, activity: parseTaskGraph(value.activity) };
    case "bot.marks":
      return { type: value.type, marks: parseBotMarks(value.marks) };
    case "conversation.view": {
      const conversationId = requireId(value.conversationId, "conversationId");
      if (
        !isRecord(value.view) ||
        !isRecord(value.view.conversation) ||
        !Array.isArray(value.view.entries) ||
        !isRecord(value.view.docs)
      ) {
        throw new Error("Conversation view payload is invalid");
      }
      return {
        type: value.type,
        conversationId,
        view: value.view as unknown as ConversationView,
      };
    }
    case "conversation.ops": {
      const conversationId = requireId(value.conversationId, "conversationId");
      if (!Array.isArray(value.ops)) throw new Error("Conversation operations payload is invalid");
      for (const op of value.ops) assertValidOp(op);
      return { type: value.type, conversationId, ops: value.ops as Op[] };
    }
    case "presence.typing": {
      const conversationId = requireId(value.conversationId, "conversationId");
      if (
        !Array.isArray(value.usernames) ||
        !value.usernames.every((username) => typeof username === "string")
      ) {
        throw new Error("Typing presence payload is invalid");
      }
      return { type: value.type, conversationId, usernames: value.usernames };
    }
    case "command.result": {
      if (typeof value.command !== "string") throw new Error("Command result command is invalid");
      // A result for a command this client never sends (a newer agent's): nothing waits for it.
      if (!isCommandType(value.command)) {
        return { type: "unknown", rawType: `command.result:${value.command}` };
      }
      const command = value.command;
      const requestId = requireRequestId(value.requestId);
      if (value.ok === true) {
        const conversationId = optionalId(value.conversationId, "conversationId");
        const submissionId = optionalId(value.submissionId, "submissionId");
        const placement =
          value.placement === "pending" || value.placement === "terminal"
            ? value.placement
            : optionalId(value.placement, "placement");
        if (
          value.page !== undefined &&
          (!isRecord(value.page) ||
            !Array.isArray(value.page.items) ||
            !value.page.items.every(isRecord) ||
            (value.page.next !== undefined && !isRecord(value.page.next)))
        ) {
          throw new Error("Entries page is invalid");
        }
        if (
          value.withdrawn !== undefined &&
          (!Array.isArray(value.withdrawn) ||
            !value.withdrawn.every((text) => typeof text === "string"))
        ) {
          throw new Error("Withdrawn messages are invalid");
        }
        return {
          type: value.type,
          command,
          requestId,
          ok: true,
          ...(conversationId === undefined ? {} : { conversationId }),
          ...(submissionId === undefined ? {} : { submissionId }),
          ...(placement === undefined ? {} : { placement }),
          ...(value.page === undefined
            ? {}
            : { page: value.page as unknown as { items: EntryRecord[]; next?: Cursor } }),
          ...(value.options === undefined ? {} : { options: parseOptions(value.options) }),
          ...(value.usage === undefined ? {} : { usage: parseUsageReadout(value.usage) }),
          ...(value.diag === undefined ? {} : { diag: parseDiagSnapshot(value.diag) }),
          ...(value.withdrawn === undefined ? {} : { withdrawn: value.withdrawn as string[] }),
          ...(value.search === undefined ? {} : { search: parseHistorySearch(value.search) }),
        };
      }
      if (value.ok === false) {
        return {
          type: value.type,
          command,
          requestId,
          ok: false,
          error: requireError(value.error),
        };
      }
      throw new Error("Command result payload is invalid");
    }
    case "diag.event":
      return { type: value.type, event: parseDiagEvent(value.event) };
    case "approvals.list": {
      if (!Array.isArray(value.approvals)) throw new Error("Approvals payload is invalid");
      return { type: value.type, approvals: value.approvals.map(parseApprovalSummary) };
    }
    case "workers.list": {
      if (!Array.isArray(value.workers)) throw new Error("Workers payload is invalid");
      const plans = parsePlans(value.plans);
      return {
        type: value.type,
        workers: value.workers.map(parseWorkerSummary),
        ...(plans.length === 0 ? {} : { plans }),
      };
    }
    case "error":
      return { type: value.type, error: requireError(value.error) };
    default:
      // A newer agent's event: ignorable, never a protocol error.
      return { type: "unknown", rawType: value.type };
  }
}
