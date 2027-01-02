/**
 * What is set up on this MiPi for the chat that asks (MIPI-237): each feature says for itself whether it is on, off or
 * unavailable there, and where the owner changes it. A tool that is off is never offered, so without this a bot can't
 * tell "switched off for me" from "doesn't exist", and guesses. An extension registers a source
 * (`MipiExtension.featureStatus`), and the `status` extension's tool reads them all.
 *
 * A source only reads the owner's settings: it contacts no computer, browser or service, changes nothing, and returns
 * fixed words and names the owner gave, never a service's own text, a tool's definition or a secret.
 *
 * Core code: it names no extension.
 */
import { type BotKind, ConversationMeta, toolGroupsOf } from "./conversations.ts";
import type { Context } from "./pi/context.ts";
import type { ConversationId, ToolExecutionApi, Tx } from "./pi/durable.ts";

/** Who asks, as far as a feature depends on it. */
export type Asker =
  /** MiPi or a purpose bot. `toolGroups`: the opt-in groups the owner turned on for it. */
  | {
      readonly kind: "main" | "bot";
      readonly id: number;
      readonly name: string;
      readonly toolGroups: readonly string[];
    }
  /** A cobot, which uses its bot's groups and grants. No `bot`: it is archived or gone. */
  | {
      readonly kind: "cobot";
      readonly bot?: { readonly id: number; readonly name: string };
      readonly toolGroups: readonly string[];
    }
  /** A side chat, a fork or a chat from before bots: it acts for no bot. */
  | { readonly kind: "chat" };

/** `on` means offered, not that a call would run on this turn: grants, cards and turn rules still apply. */
export type FeatureState = "on" | "off" | "unavailable" | "not for this chat" | "unknown";

export interface FeatureStatus {
  /** The feature's name, as Settings writes it. */
  readonly label: string;
  readonly state: FeatureState;
  /** Why, and where the owner changes it. Whole sentences for the model. */
  readonly detail: string;
}

export type FeatureStatusApi = Pick<
  ToolExecutionApi,
  "commit" | "conversationId" | "now" | "registry"
>;

/** What an extension registers (`MipiExtension.featureStatus`). */
export interface FeatureStatusSource {
  readonly label: string;
  /** Undefined: nothing to say to this asker. Reads only. */
  read(
    asker: Asker,
    api: FeatureStatusApi,
    context: Context,
  ): Promise<Omit<FeatureStatus, "label"> | undefined>;
}

const UNNAMED = "this bot";

/** Who a conversation is, read in the caller's commit. */
export async function askerOf(tx: Tx, conversationId: ConversationId): Promise<Asker> {
  const meta = await tx.doc(ConversationMeta, conversationId);
  const kind: BotKind | undefined = meta.kind;
  switch (kind) {
    case "main":
    case "bot":
      return {
        kind,
        id: conversationId,
        name: meta.name ?? UNNAMED,
        toolGroups: await toolGroupsOf(tx, meta),
      };
    case "cobot": {
      const toolGroups = await toolGroupsOf(tx, meta);
      if (meta.bot === undefined) return { kind, toolGroups };
      const bot = await tx.doc(ConversationMeta, meta.bot as ConversationId);
      const live = (bot.kind === "main" || bot.kind === "bot") && bot.archivedAt === undefined;
      return {
        kind,
        ...(live ? { bot: { id: meta.bot, name: bot.name ?? "its bot" } } : {}),
        toolGroups,
      };
    }
    case "chat":
    case undefined:
      return { kind: "chat" };
    default: {
      const _: never = kind;
      return { kind: "chat" };
    }
  }
}

/** The sources the extensions in use register. */
export class FeatureStatuses {
  readonly #sources: readonly FeatureStatusSource[];

  constructor(sources: readonly FeatureStatusSource[] = []) {
    const labels = new Set<string>();
    for (const { label } of sources) {
      if (labels.has(label)) throw new Error(`Feature status "${label}" is registered twice`);
      labels.add(label);
    }
    this.#sources = sources;
  }

  /** Every feature with something to say to this chat. One that can't be read is `unknown`, never left out. */
  async read(api: FeatureStatusApi, context: Context): Promise<readonly FeatureStatus[]> {
    const asker = await api.commit((tx) => askerOf(tx, api.conversationId), context);
    const found: FeatureStatus[] = [];
    for (const source of this.#sources) {
      try {
        const status = await source.read(asker, api, context);
        if (status !== undefined) found.push({ label: source.label, ...status });
      } catch (error) {
        console.error("feature-status", source.label, String(error));
        found.push({
          label: source.label,
          state: "unknown",
          detail: "Its state couldn't be read just now. Say so, and don't guess.",
        });
      }
    }
    return found;
  }
}
