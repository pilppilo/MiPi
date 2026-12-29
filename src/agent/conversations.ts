/**
 * MiPi's own per-conversation state, and which conversation each channel talks to. Every door goes through here, so
 * the profile, model and title of a conversation never depend on the door a message came through.
 */
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import {
  configure,
  type ConversationId,
  type Cursor,
  defineDoc,
  defineDocFamily,
  type Extension,
  type Harness,
} from "./pi/durable.ts";
import { AgentSettings } from "./settings.ts";
import type { BotPersonality } from "../lib/personality.ts";
import {
  DEFAULT_PROFILE,
  isProfileName,
  MAIN_PROFILE,
  PICKABLE_PROFILES,
  type ProfileName,
  RELAY_PROFILE,
  type Profiles,
} from "./profiles.ts";

type Tx = Parameters<typeof configure>[0];

/**
 * What a conversation is since bots (COD-197): absent on a conversation older than bots, a fork and a subagent's.
 * `chat` is the owner's side chat (MIPI-136): standalone, under no bot, and acting for none.
 */
export type BotKind = "main" | "bot" | "cobot" | "chat";

export type ConversationMetaState = {
  /** Shown in the conversation list. Unset until the first message. */
  title?: string;
  /** The tool profile the conversation runs with. Unset on conversations older than profiles: `default`. */
  profile?: ProfileName;
  // Bot fields (COD-197), all optional so the document stays version 1: an older build ignores them. The bot index
  // (names, the main bot) is the session's `app.bots` (`bots.ts`).
  /**
   * `main` (MiPi), `bot` (a purpose bot), `cobot` (made by a bot, MIPI-136) or `chat` (the owner's side chat). Absent: a
   * chat from before bots, a fork or a subagent's.
   */
  kind?: BotKind;
  /**
   * A bot's, cobot's or side chat's display name. Top-level bot names are unique, ignoring case; a cobot's among its
   * bot's live cobots.
   */
  name?: string;
  /** A purpose bot's purpose: also its `instructions`, so it is fixed and its prompt prefix stays cached. */
  purpose?: string;
  /** A cobot's bot (its conversation id). A side chat has none. */
  bot?: number;
  /**
   * How the bot sounds (MIPI-147); unset is the default. Set by the owner on MiPi or a purpose bot, copied to a cobot
   * when it's made, and kept by a fork. Never set by a model tool.
   */
  personality?: BotPersonality;
  /** `owner`, or `bot:<name>` for a bot or cobot made by another bot. */
  createdBy?: string;
  /** When it was archived. A chat from before bots is archived when MiPi is made. */
  archivedAt?: number;
  /**
   * The opt-in tool groups the owner turned on for MiPi or a purpose bot (MIPI-153), sorted; unset when none. Only the
   * owner sets it (`conversation.configure`), never a model tool. A cobot has none of its own: it uses its bot's
   * (`toolGroupsOf`). A fork drops it with the other bot fields.
   */
  toolGroups?: string[];
};

export const ConversationMeta = defineDoc<ConversationMetaState>({
  kind: "app.conversation",
  version: 1,
  scope: "conversation",
  history: "latest",
  // A fork keeps its parent's profile and title.
  fork: "current",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** Channels that open conversations, and the profile each starts them on. */
export type Channel = "web" | "telegram" | "relay";

/**
 * The profile a channel starts a conversation on, where it still starts one (an agent without MiPi). Every door the
 * same since bots (COD-197): the relay reaches MiPi like the others, and `pidu` is only its chats from before.
 */
export function startingProfile(_channel: Channel, configured: ProfileName): ProfileName {
  return configured;
}

/**
 * A channel key (`web`, `tg:<chat_id>`, `relay:pidu`) mapped to the conversation it talks to. `bots` marks a binding
 * written since bots (COD-197): one without it, read once MiPi exists, still points where an older build left it and
 * moves to its bot (`resolveBinding`).
 */
export const ChannelBindings = defineDocFamily<{ conversationId?: number; bots?: true }, null>({
  family: true,
  kind: "app.channel-binding",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** Drops the bot fields from a conversation's meta: a fork is a chat of its own, not a copy of its bot. */
export function clearBotFields(meta: ConversationMetaState): void {
  // `personality` stays (MIPI-147): a fork keeps its parent's voice.
  delete meta.kind;
  delete meta.name;
  delete meta.purpose;
  delete meta.bot;
  delete meta.createdBy;
  delete meta.archivedAt;
  delete meta.toolGroups;
}

/**
 * The opt-in tool groups a conversation runs with (MIPI-153): MiPi's or a purpose bot's own, a cobot's bot's, and none
 * for anything else (a side chat, a chat from before bots, a fork, a subagent's). A copy, safe after the commit.
 */
export async function toolGroupsOf(
  tx: Tx,
  meta: Readonly<ConversationMetaState>,
): Promise<string[]> {
  const kind = meta.kind;
  switch (kind) {
    case "main":
    case "bot":
      return [...(meta.toolGroups ?? [])];
    case "cobot": {
      if (meta.bot === undefined) return [];
      const parent = await tx.doc(ConversationMeta, meta.bot as ConversationId);
      return parent.kind === "main" || parent.kind === "bot" ? [...(parent.toolGroups ?? [])] : [];
    }
    case "chat":
    case undefined:
      return [];
    default: {
      const _: never = kind;
      return [];
    }
  }
}

export function profileOf(meta: Readonly<ConversationMetaState> | undefined): ProfileName {
  return isProfileName(meta?.profile) ? meta.profile : DEFAULT_PROFILE;
}

/**
 * Switches a conversation's profile: what it is offered changes from its next request. Only the tools change, never the
 * extensions it has switched off: Pi Durable offers a tool only while its extension is selected.
 */
export async function setProfile(
  tx: Tx,
  conversationId: ConversationId,
  profile: ProfileName,
  profiles: Profiles,
): Promise<void> {
  const meta = await tx.doc(ConversationMeta, conversationId);
  const refused = profileRefusal(meta, profile);
  if (refused !== undefined) throw new Error(refused);
  // A bot's tool groups its new profile doesn't declare go (MIPI-153): on "Just chat" it has none, and switching back
  // never turns one on again without the owner.
  const pruned = pruneToolGroups(meta, profiles.groupsOf(profile));
  // Its bot's tool groups too: stored with the tools, so a toggle or a restore calls this again.
  const groups = await toolGroupsOf(tx, meta);
  await configure(tx, conversationId, { tools: profiles.toolsFor(profile, meta.kind, groups) });
  meta.profile = profile;
  // Its cobots use its groups: theirs change in the same commit.
  if (pruned) {
    for (const cobot of await cobotsOf(tx, conversationId)) {
      const cobotMeta = await tx.doc(ConversationMeta, cobot);
      await setProfile(tx, cobot, profileOf(cobotMeta), profiles);
    }
  }
}

/** Drops a bot's tool groups that `offered` doesn't hold; whether any went. */
function pruneToolGroups(meta: ConversationMetaState, offered: readonly string[]): boolean {
  if (meta.kind !== "main" && meta.kind !== "bot") return false;
  const groups = meta.toolGroups ?? [];
  const kept = groups.filter((group) => offered.includes(group));
  if (kept.length === groups.length) return false;
  if (kept.length === 0) delete meta.toolGroups;
  else meta.toolGroups = kept;
  return true;
}

/**
 * Every cobot of `bot`, archived ones too (an archived cobot's tools are set again on restore anyway): by scanning,
 * since cobots aren't indexed. Only when a bot's tool groups change.
 */
async function cobotsOf(tx: Tx, bot: ConversationId): Promise<ConversationId[]> {
  const found: ConversationId[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanConversations({}, 100, cursor);
    for (const record of page.items) {
      if (record.owner !== undefined || record.id === bot) continue;
      const meta = await tx.doc(ConversationMeta, record.id);
      if (meta.kind === "cobot" && meta.bot === bot) found.push(record.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return found;
}

/**
 * Why a conversation can't switch to `profile` (COD-197): MiPi alone runs on `main`, and always does, and no
 * conversation newly takes `pidu`, kept only for the relay's chats from before bots. Its current profile can always be
 * applied again (the startup sync does).
 */
export function profileRefusal(
  meta: Readonly<Pick<ConversationMetaState, "kind" | "profile">>,
  profile: ProfileName,
): string | undefined {
  if (meta.kind === "main" && profile !== MAIN_PROFILE)
    return "MiPi always runs on the main profile.";
  if (meta.kind !== "main" && profile === MAIN_PROFILE)
    return "Only MiPi runs on the main profile.";
  if (profile === RELAY_PROFILE && meta.profile !== RELAY_PROFILE) {
    return `${RELAY_PROFILE} is kept for the relay's chats from before bots. Pick one of: ${PICKABLE_PROFILES.join(", ")}.`;
  }
  return undefined;
}

/**
 * The bots (COD-197): which conversation is MiPi, and every bot's name. A session document,
 * so finding a bot by name (and, later, counting the active ones) never scans conversations. Written once by
 * `ensureBots` (`bots.ts`), then as bots are made and renamed.
 */
export type BotsState = {
  /** MiPi, the main bot. Unset until the first start of a build with bots. */
  mainId?: number;
  /** Every top-level bot's name, lowercased, to its conversation. */
  names?: Record<string, number>;
  /** When MiPi was made, and older chats archived. */
  madeAt?: number;
  // Archive (COD-198), optional so the document stays version 1.
  /**
   * Every archived conversation's id, with when it was archived: bots, their cobots, side chats and the chats from
   * before bots. The
   * one index visibility, the doors and the schedules read (`archive.ts`), so none reads a conversation's documents.
   * Unset on an agent made before archive: `ensureBots` fills it once.
   */
  archived?: Record<string, number>;
  /**
   * Channel keys that fell back to MiPi because their bot was archived, to the bot they were bound to. Restore binds
   * each back unless it was bound elsewhere since (`bindChannel` drops the key).
   */
  released?: Record<string, number>;
  /** One-time reminders that came due while their bot was archived: sent, marked late, on restore. */
  held?: HeldReminder[];
  /**
   * When the side chats were split from cobots (MIPI-136): every conversation an older build stored as a `cobot` (all of
   * them the owner's side chats) became a `chat`, once (`splitSideChats`, `bots.ts`). Unset until then.
   */
  chatsSplitAt?: number;
};

/**
 * A one-time reminder parked while its bot was archived (COD-198). Everything restore needs to send it, so core never
 * reads the reminders' tasks; the destination is opaque, as delivery's always is.
 */
export type HeldReminder = {
  readonly id: string;
  /** The archived conversation it was made in, where it is sent on restore. */
  readonly conversationId: number;
  readonly instruction: string;
  /** The time it was for. */
  readonly dueAt: number;
  /** The owner's zone when it was made, if the reminder kept one. */
  readonly zone?: string;
  /** The request id restore sends it with: one per reminder, so a second restore sends nothing twice. */
  readonly requestId: string;
  readonly destination: { readonly kind: string; readonly [field: string]: string | number };
};

export const BOTS_KIND = "app.bots";

export const Bots = defineDoc<BotsState>({
  kind: BOTS_KIND,
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/**
 * The conversation a channel key is bound to.
 *
 * Once MiPi exists (`Bots.mainId`), a binding written before bots, or none at all, moves to its bot on its first read
 * and is marked `bots`: so every door, the relay's too, reaches MiPi without core having to list the doors' keys, which
 * Pi Durable can't do for a document family. A binding marked `bots` stays where it is (a `/bot` choice survives a
 * restart). `rebind` explicitly binds a new ownerless chat.
 *
 * Before MiPi exists (an agent opened without `ensureBots`), an unbound key gets a new conversation on `profile`.
 */
export async function boundConversation(
  tx: Tx,
  key: string,
  profile: ProfileName,
  profiles: Profiles,
  options: { readonly rebind?: boolean } = {},
): Promise<ConversationId> {
  const binding = await tx.doc(ChannelBindings, key, null);
  const bots = await tx.doc(Bots);
  if (options.rebind !== true) {
    // pi-ledger L10: a binding to an archived bot falls back to MiPi on its first read (COD-198), for the same reason
    // an unmarked one moves there: bindings can't be listed, so archive can't move them in its own commit.
    if (
      binding.bots === true &&
      binding.conversationId !== undefined &&
      bots.mainId !== undefined &&
      bots.archived?.[String(binding.conversationId)] !== undefined
    ) {
      bots.released = { ...bots.released, [key]: binding.conversationId };
      binding.conversationId = bots.mainId;
    }
    // pi-ledger L10: an unmarked binding moves to MiPi here, on its first read, since bindings can't be listed.
    const target = binding.bots === true ? binding.conversationId : bots.mainId;
    const current = target ?? binding.conversationId;
    if (current !== undefined) {
      const bound = await tx.conversation(current as ConversationId);
      if (bound === undefined) {
        // MiPi or a bound bot gone means the data is broken: say so rather than quietly start another chat.
        if (target !== undefined) throw new Error(`Conversation ${current} for ${key} is missing`);
      } else {
        if (target !== undefined && binding.bots !== true) {
          binding.conversationId = bound.id;
          binding.bots = true;
        }
        return bound.id;
      }
    }
  }
  const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
  await setProfile(tx, id, profile, profiles);
  binding.conversationId = id;
  if (bots.mainId !== undefined) binding.bots = true;
  // Bound to a chat of its own: restoring its old bot no longer takes it back.
  unrelease(bots, key);
  return id;
}

/** Drops a released key: the channel was bound somewhere since its bot was archived. */
function unrelease(bots: BotsState, key: string): void {
  if (bots.released?.[key] === undefined) return;
  const { [key]: _, ...rest } = bots.released;
  bots.released = rest;
}

/** Binds a channel key to a conversation, marked as chosen since bots: it stays there across restarts (`/bot`). */
export async function bindChannel(
  tx: Tx,
  key: string,
  conversationId: ConversationId,
): Promise<void> {
  const binding = await tx.doc(ChannelBindings, key, null);
  binding.conversationId = conversationId;
  binding.bots = true;
  unrelease(await tx.doc(Bots), key);
}

/**
 * Gives every conversation the tools its profile names, where they differ: a conversation older than profiles got its
 * profile's name but kept the tools it was created with, so it could show `default` and offer no `schedule`. Every
 * ownerless conversation counts, forks included; a subagent's conversation belongs to the tool that made it. Writes
 * nothing when all match. Returns the conversations it changed.
 */
export async function syncProfileTools(
  harness: Harness,
  profiles: Profiles,
): Promise<ConversationId[]> {
  const context = BACKGROUND_CONTEXT;
  // Once every conversation has its tools, new ones get them when they're made: the pass is needed again only when a
  // profile's tools change. Steady-state starts stop here, after one read.
  const digest = profiles.digest();
  const synced = await harness.commit(
    async (tx) => (await tx.doc(AgentSettings)).profileTools === digest,
    context,
  );
  if (synced) return [];
  const conversations = await harness.commit(async (tx) => {
    const found: Array<{
      id: ConversationId;
      profile: ProfileName;
      kind?: BotKind;
      groups: string[];
    }> = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, 100, cursor);
      for (const record of page.items) {
        if (record.owner !== undefined) continue;
        const meta = await tx.doc(ConversationMeta, record.id);
        found.push({
          id: record.id,
          profile: profileOf(meta),
          ...(meta.kind === undefined ? {} : { kind: meta.kind }),
          // Its bot's tool groups (MIPI-153): without them, a new tool in a group would strip the group from every bot.
          groups: await toolGroupsOf(tx, meta),
        });
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return found;
  }, context);
  const changed: ConversationId[] = [];
  for (const { id, profile, kind, groups } of conversations) {
    const conversation = await harness.conversation(id, context);
    if (conversation === undefined) continue;
    const agent = await conversation.agent(context);
    const offered = agent.tools.map(({ name }) => name).sort();
    // Only what its selected extensions provide: a switched-off extension's tools stay off (COD-209).
    const provided = new Set(
      agent.extensions.flatMap(({ tools }) => (tools ?? []).map(({ name }) => name)),
    );
    const expected = profiles
      .toolsFor(profile, kind, groups)
      .map(({ name }) => name)
      .filter((name) => provided.has(name))
      .sort();
    if (offered.join("\n") === expected.join("\n")) continue;
    // Only the tools and the profile's name: the model and everything else stay as they are.
    await harness.commit((tx) => setProfile(tx, id, profile, profiles), context);
    changed.push(id);
  }
  await harness.commit(async (tx) => {
    (await tx.doc(AgentSettings)).profileTools = digest;
  }, context);
  return changed;
}

/**
 * Sets which extensions a conversation has switched off: the whole list, as a `{ remove }` edit of the default selection
 * (never an array, so what stays selected keeps the default's order and the prompt prefix stays cacheable). An empty
 * list selects the default again. Only extensions the composition says are switchable may be passed (`composeAgent`).
 */
export async function setExtensionsOff(
  tx: Tx,
  conversationId: ConversationId,
  off: readonly Extension[],
): Promise<void> {
  await configure(tx, conversationId, {
    extensions: off.length === 0 ? null : { remove: [...off] },
  });
}
