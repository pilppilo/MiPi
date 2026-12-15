/**
 * Bots (COD-197): MiPi is the main bot, and every other bot is a conversation with a name and a purpose. A bot *is*
 * its conversation: its record is the bot fields on `app.conversation`, and the session's `app.bots` indexes them
 * (`conversations.ts`). Core code: the doors reach bots through their bindings (`boundConversation`).
 *
 * The first start of a build with bots makes MiPi and archives every chat from before bots, in one commit
 * (`ensureBots`). Every door's binding follows to MiPi on its first read, the relay's included, since Pi Durable can't
 * list a document family. The relay can be pointed at a purpose bot of its own later (COD-199).
 *
 * Three other kinds of conversation hang around the bots (MIPI-136): a cobot is a worker a bot made, with a purpose of
 * its own, that acts for its bot; a side chat (`chat`) is the owner's own chat under no bot, acting for none; a helper
 * (a subagent) belongs to the tool call that made it and has no kind at all.
 */
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import {
  configure,
  type ConversationId,
  type Cursor,
  type Harness,
  type Tx,
} from "./pi/durable.ts";
import { archivedIn, backfillArchived } from "./archive.ts";
import { Bots, type BotsState, ConversationMeta, profileOf, setProfile } from "./conversations.ts";
import { MAIN_PROFILE, PICKABLE_PROFILES, type ProfileName, type Profiles } from "./profiles.ts";

export const ACTIVE_BOT_LIMIT = 20;

/** The main bot's name. */
export const MAIN_BOT_NAME = "MiPi";

/** Bot names are 1 to 40 characters. */
export const BOT_NAME_MAX = 40;

/** A name as the index compares it: trimmed, lowercased. */
export const botNameKey = (name: string): string => name.trim().toLowerCase();

/** How many live cobots one bot may have (MIPI-136): a bot makes them without asking, so the number is capped. */
export const COBOT_LIMIT = 10;

/** Why `name` can't name a side chat (MIPI-136), or undefined when it can. Side chat names needn't be unique. */
export function sideChatNameRefusal(name: string): string | undefined {
  return nameRefusal(name, "side chat");
}

function nameRefusal(name: string, kind: "bot" | "cobot" | "side chat"): string | undefined {
  const trimmed = name.trim();
  if (trimmed.length === 0) return `A ${kind} needs a name.`;
  if ([...trimmed].length > BOT_NAME_MAX)
    return `A ${kind}'s name is at most ${BOT_NAME_MAX} characters.`;
  return undefined;
}

/** Why `name` can't name a new bot (or a renamed one, other than `self`), or undefined when it can. */
export function botNameRefusal(
  bots: Readonly<BotsState>,
  name: string,
  self?: number,
): string | undefined {
  const refused = nameRefusal(name, "bot");
  if (refused !== undefined) return refused;
  const trimmed = name.trim();
  const taken = bots.names?.[botNameKey(trimmed)];
  if (taken !== undefined && taken !== self) {
    // An archived bot keeps its name (COD-198), so restoring it never collides: say why, since it isn't listed.
    return archivedIn(bots, taken)
      ? `There is already an archived bot named ${trimmed}. Restore it or pick another name.`
      : `There is already a bot named ${trimmed}.`;
  }
  return undefined;
}

/** Creates a bot's conversation and records it: in the caller's commit. `purpose` becomes its instructions. */
export async function createBot(
  tx: Tx,
  bot: {
    readonly kind: "main" | "bot";
    readonly name: string;
    readonly purpose?: string;
    readonly profile: ProfileName;
    readonly createdBy: string;
  },
  profiles: Profiles,
): Promise<ConversationId> {
  const bots = await tx.doc(Bots);
  const refused = botNameRefusal(bots, bot.name);
  if (refused !== undefined) throw new Error(refused);
  if (bot.kind === "bot") {
    if (!PICKABLE_PROFILES.includes(bot.profile)) {
      throw new Error(
        `${bot.profile} can't be a bot's profile: pick one of ${PICKABLE_PROFILES.join(", ")}.`,
      );
    }
    const active = Object.values(bots.names ?? {}).filter(
      (id) => id !== bots.mainId && !archivedIn(bots, id),
    );
    if (active.length >= ACTIVE_BOT_LIMIT)
      throw new Error(`There are already ${ACTIVE_BOT_LIMIT} active purpose bots.`);
  }
  const id = await createBotConversation(tx, bot, profiles);
  bots.names = { ...bots.names, [botNameKey(bot.name)]: id };
  return id;
}

/**
 * Opens a side chat (MIPI-136): the owner's own chat, under no bot. It acts for no bot, so it never uses a vault grant
 * and is never offered vault or bot tools, whatever its profile (`Profiles.toolsFor`). In the caller's commit.
 */
export async function createSideChat(
  tx: Tx,
  name: string,
  profile: ProfileName,
  profiles: Profiles,
): Promise<ConversationId> {
  const refused = sideChatNameRefusal(name);
  if (refused !== undefined) throw new Error(refused);
  return createBotConversation(tx, { kind: "chat", name, profile, createdBy: "owner" }, profiles);
}

/** What a bot asks for when it makes a cobot (MIPI-136). */
export type CobotRequest = {
  readonly name: string;
  readonly purpose: string;
  readonly profile: ProfileName;
};

/** Whether a bot can make a cobot now (`cobotRefusal`). */
export type CobotCheck =
  | { readonly kind: "ok"; readonly parentName: string }
  | { readonly kind: "refused"; readonly reason: string };

/**
 * Why `parent` can't make a cobot named `name` now, or undefined when it can (MIPI-136): only a live MiPi or purpose
 * bot makes cobots (a cobot never does), a cobot's name is unique among its bot's live cobots, ignoring case, and a bot
 * has at most `COBOT_LIMIT` live ones. Read in a commit.
 */
export async function cobotRefusal(
  tx: Tx,
  parent: ConversationId,
  name: string,
): Promise<CobotCheck> {
  const meta = await tx.doc(ConversationMeta, parent);
  if (meta.kind === "cobot")
    return { kind: "refused", reason: "A cobot can't make cobots of its own." };
  if (
    (meta.kind !== "main" && meta.kind !== "bot") ||
    meta.name === undefined ||
    meta.archivedAt !== undefined ||
    archivedIn(await tx.doc(Bots), parent)
  ) {
    return { kind: "refused", reason: "Only MiPi or a live purpose bot can make cobots." };
  }
  const refused = await cobotNameRefusal(tx, parent, name);
  if (refused !== undefined) return { kind: "refused", reason: refused };
  const live = await liveCobots(tx, parent);
  if (live.length >= COBOT_LIMIT) {
    return {
      kind: "refused",
      reason: `${meta.name} already has ${COBOT_LIMIT} live cobots. Archive one before making another.`,
    };
  }
  return { kind: "ok", parentName: meta.name };
}

/**
 * Why `name` can't name a cobot of `parent` (or a renamed one, other than `self`), or undefined when it can: unique
 * among the bot's live cobots, ignoring case, so a bot's cobot tools never meet two of one name (MIPI-136).
 */
export async function cobotNameRefusal(
  tx: Tx,
  parent: ConversationId,
  name: string,
  self?: ConversationId,
): Promise<string | undefined> {
  const refused = nameRefusal(name, "cobot");
  if (refused !== undefined) return refused;
  const key = botNameKey(name);
  const taken = (await liveCobots(tx, parent)).some(
    (cobot) => cobot.id !== self && botNameKey(cobot.name) === key,
  );
  return taken ? `There is already a live cobot named ${name.trim()}.` : undefined;
}

/**
 * Makes a cobot of `parent` (MIPI-136), in the caller's commit: a conversation of its own with its own name, purpose
 * (its fixed instructions) and pickable profile, under its bot. It acts for its bot, so it uses the bot's vault grants
 * (`resolveBotId`) and is archived with it. Refused as `cobotRefusal` says. It reads the bot's cobots first, so call it
 * before the commit's first table write: one cobot per commit.
 */
export async function createCobot(
  tx: Tx,
  parent: ConversationId,
  request: CobotRequest,
  profiles: Profiles,
): Promise<ConversationId> {
  if (!PICKABLE_PROFILES.includes(request.profile)) {
    throw new Error(
      `${request.profile} can't be a cobot's profile: pick one of ${PICKABLE_PROFILES.join(", ")}.`,
    );
  }
  if (request.purpose.trim().length === 0) throw new Error("A cobot needs a purpose.");
  const checked = await cobotRefusal(tx, parent, request.name);
  if (checked.kind === "refused") throw new Error(checked.reason);
  // MIPI-147: a cobot sounds like its bot, as the bot is now; later edits to the bot don't reach it.
  const personality = (await tx.doc(ConversationMeta, parent)).personality;
  const id = await createBotConversation(
    tx,
    {
      kind: "cobot",
      bot: parent,
      name: request.name,
      purpose: request.purpose,
      profile: request.profile,
      createdBy: `bot:${checked.parentName}`,
    },
    profiles,
  );
  // A plain copy, not the parent's live document state (as `conversationSummary` does in agent-do.ts).
  if (personality !== undefined) {
    (await tx.doc(ConversationMeta, id)).personality = {
      preset: personality.preset,
      ...(personality.note === undefined ? {} : { note: personality.note }),
    };
  }
  return id;
}

async function createBotConversation(
  tx: Tx,
  bot: {
    readonly name: string;
    readonly purpose?: string | undefined;
    readonly profile: ProfileName;
    readonly createdBy: string;
  } & (
    | { readonly kind: "main" | "bot" | "chat" }
    | { readonly kind: "cobot"; readonly bot: ConversationId }
  ),
  profiles: Profiles,
): Promise<ConversationId> {
  const name = bot.name.trim();
  const purpose = bot.purpose?.trim();
  const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
  const meta = await tx.doc(ConversationMeta, id);
  // The kind first: only MiPi may run on `main` (`profileRefusal`).
  meta.kind = bot.kind;
  if (bot.kind === "cobot") meta.bot = bot.bot;
  meta.name = name;
  meta.createdBy = bot.createdBy;
  if (purpose !== undefined && purpose.length > 0) {
    meta.purpose = purpose;
    // Its own section after every extension section: the preamble and its stamp rule stay, and it is fixed.
    await configure(tx, id, { instructions: purpose });
  }
  await setProfile(tx, id, bot.profile, profiles);
  return id;
}

/**
 * Makes MiPi once: on the first start of a build with bots, and never again. In the same commit, every
 * ownerless chat from before bots is archived (`archivedAt`), to wait for Settings → Archived (COD-201) rather than
 * fill the bots list. Their transcripts, reminders and relay receipts are untouched. Returns whether it made them.
 */
export async function ensureBots(
  harness: Harness,
  profiles: Profiles,
  now: number,
): Promise<boolean> {
  return harness.commit(async (tx) => {
    const bots = await tx.doc(Bots);
    if (bots.mainId !== undefined) {
      // Made by a build before archive (COD-198): its archived chats join the index once.
      await backfillArchived(tx, bots);
      // Made by a build before side chats (MIPI-136): its cobots become side chats once.
      await splitSideChats(tx, bots, now);
      return false;
    }
    // Reads first: the older chats, before this commit creates anything.
    const older: ConversationId[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, 100, cursor);
      for (const record of page.items) {
        if (record.owner !== undefined) continue;
        const meta = await tx.doc(ConversationMeta, record.id);
        if (meta.kind === undefined && meta.archivedAt === undefined) older.push(record.id);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    for (const id of older) (await tx.doc(ConversationMeta, id)).archivedAt = now;
    bots.archived = Object.fromEntries(older.map((id) => [String(id), now]));
    const mainId = await createBot(
      tx,
      { kind: "main", name: MAIN_BOT_NAME, profile: MAIN_PROFILE, createdBy: "owner" },
      profiles,
    );
    bots.mainId = mainId;
    bots.madeAt = now;
    // Nothing before bots was a cobot: there is nothing to split.
    bots.chatsSplitAt = now;
    return true;
  }, BACKGROUND_CONTEXT);
}

/**
 * Splits the side chats from the cobots, once (MIPI-136), in the caller's commit. Before it, the only way to make a
 * cobot was the owner's "New side chat" (web), `/new` (Telegram) or restoring a chat from before bots, so every stored
 * `cobot` is the owner's side chat: it becomes a `chat` under no bot. From this commit its bot's vault grants and
 * archive no longer reach it, and its tools drop the vault's on this start (`syncProfileTools`). Ids stay, so its
 * bindings, reminders and transcript stay with it. One archived with its bot stays archived, restored on its own.
 * Returns the conversations it changed.
 */
export async function splitSideChats(
  tx: Tx,
  bots: BotsState,
  now: number,
): Promise<ConversationId[]> {
  if (bots.chatsSplitAt !== undefined) return [];
  const split: ConversationId[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanConversations({}, 100, cursor);
    for (const record of page.items) {
      if (record.owner !== undefined) continue;
      const meta = await tx.doc(ConversationMeta, record.id);
      if (meta.kind !== "cobot") continue;
      meta.kind = "chat";
      delete meta.bot;
      split.push(record.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  bots.chatsSplitAt = now;
  return split;
}

/**
 * Renames a bot, cobot or side chat in the caller’s commit. Only top-level bot names are indexed; a cobot's is unique
 * among its bot's live cobots (MIPI-136).
 */
export async function renameBot(tx: Tx, id: ConversationId, name: string): Promise<void> {
  const meta = await tx.doc(ConversationMeta, id);
  if (meta.kind === undefined || meta.archivedAt !== undefined) {
    throw new Error("Only a bot, a cobot or a side chat can be renamed.");
  }
  if (meta.kind === "chat") {
    const refused = sideChatNameRefusal(name);
    if (refused !== undefined) throw new Error(refused);
    meta.name = name.trim();
    return;
  }
  if (meta.kind === "cobot") {
    if (meta.bot === undefined) throw new Error("This cobot has no bot.");
    const refused = await cobotNameRefusal(tx, meta.bot as ConversationId, name, id);
    if (refused !== undefined) throw new Error(refused);
    meta.name = name.trim();
    return;
  }
  const bots = await tx.doc(Bots);
  const refused = botNameRefusal(bots, name, id);
  if (refused !== undefined) throw new Error(refused);
  const trimmed = name.trim();
  const names = { ...bots.names };
  if (meta.name !== undefined && names[botNameKey(meta.name)] === id) {
    delete names[botNameKey(meta.name)];
  }
  names[botNameKey(trimmed)] = id;
  bots.names = names;
  meta.name = trimmed;
}

/** A live bot, as a door lists it. */
export type LiveBot = {
  readonly id: ConversationId;
  readonly kind: "main" | "bot";
  readonly name: string;
  readonly purpose?: string;
};

/**
 * The live bots in the web list's order: MiPi first, then the purpose bots as they were made. From the name index, so
 * it never scans conversations; an archived bot (COD-198) drops out.
 */
export async function liveBots(tx: Tx): Promise<LiveBot[]> {
  const bots = await tx.doc(Bots);
  const ids = [...new Set(Object.values(bots.names ?? {}))].sort((left, right) => left - right);
  const found: LiveBot[] = [];
  for (const id of ids) {
    const meta = await tx.doc(ConversationMeta, id as ConversationId);
    if (meta.archivedAt !== undefined || meta.name === undefined) continue;
    if (meta.kind !== "main" && meta.kind !== "bot") continue;
    found.push({
      id: id as ConversationId,
      kind: meta.kind,
      name: meta.name,
      ...(meta.purpose === undefined ? {} : { purpose: meta.purpose }),
    });
  }
  return found.sort((left, right) =>
    left.kind === right.kind ? left.id - right.id : left.kind === "main" ? -1 : 1,
  );
}

/** The live bot named `name` (the whole name, ignoring case and surrounding space), if there is one. */
export async function findLiveBot(tx: Tx, name: string): Promise<LiveBot | undefined> {
  const id = (await tx.doc(Bots)).names?.[botNameKey(name)];
  return id === undefined ? undefined : (await liveBots(tx)).find((bot) => bot.id === id);
}

/** A live cobot, as the bot tools list it. */
export type LiveCobot = {
  readonly id: ConversationId;
  readonly bot: ConversationId;
  readonly name: string;
};

/**
 * The live cobots (COD-233), oldest first, each bot's or only `bot`'s: by scanning, since cobots aren't indexed. Only the
 * bot tools and cobot creation ask, on a turn of their own, so a scan per call is fine. A cobot of an archived bot is
 * archived with it. Side chats are never cobots (MIPI-136).
 */
export async function liveCobots(tx: Tx, bot?: ConversationId): Promise<LiveCobot[]> {
  const bots = await tx.doc(Bots);
  const found: LiveCobot[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanConversations({}, 100, cursor);
    for (const record of page.items) {
      if (record.owner !== undefined) continue;
      const meta = await tx.doc(ConversationMeta, record.id);
      if (meta.kind !== "cobot" || meta.bot === undefined || meta.name === undefined) continue;
      if (bot !== undefined && meta.bot !== bot) continue;
      if (meta.archivedAt !== undefined || archivedIn(bots, record.id)) continue;
      found.push({ id: record.id, bot: meta.bot as ConversationId, name: meta.name });
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return found.sort((left, right) => left.id - right.id);
}

/**
 * What looking up a cobot by name found. A bot's live cobot names are unique since MIPI-136, but a restore can bring
 * back one that shares a name, so the lookup still says so rather than pick one.
 */
export type CobotLookup =
  | { readonly kind: "found"; readonly cobot: LiveCobot }
  | { readonly kind: "missing" }
  | { readonly kind: "ambiguous"; readonly count: number };

/** `bot`'s live cobot named `name` (the whole name, ignoring case and surrounding space). Never falls back to the bot. */
export async function findLiveCobot(
  tx: Tx,
  bot: ConversationId,
  name: string,
): Promise<CobotLookup> {
  const key = botNameKey(name);
  const matches = (await liveCobots(tx, bot)).filter((cobot) => botNameKey(cobot.name) === key);
  const [cobot] = matches;
  if (cobot === undefined) return { kind: "missing" };
  return matches.length === 1
    ? { kind: "found", cobot }
    : { kind: "ambiguous", count: matches.length };
}

/**
 * The owner turns opt-in tool groups on or off for MiPi or a purpose bot (MIPI-153), in the caller's commit. Only a
 * group its profile declares; never for a cobot (it follows its bot), a side chat, a fork or a chat from before bots.
 * Its tools change from its next request, and its live cobots' in the same commit, since Pi Durable keeps each
 * conversation's tools (`setProfile`); an archived cobot catches up when it is restored (`restoreBot`).
 */
export async function switchToolGroups(
  tx: Tx,
  id: ConversationId,
  change: Readonly<Record<string, boolean>>,
  profiles: Profiles,
): Promise<void> {
  const meta = await tx.doc(ConversationMeta, id);
  if (meta.kind !== "main" && meta.kind !== "bot") {
    throw new Error(
      meta.kind === "cobot"
        ? "A cobot uses its bot's tool groups: change them on its bot"
        : "Only MiPi and purpose bots have tool groups to turn on",
    );
  }
  const profile = profileOf(meta);
  const offered = profiles.groupsOf(profile);
  const groups = new Set(meta.toolGroups ?? []);
  for (const [group, on] of Object.entries(change)) {
    if (on && !offered.includes(group)) {
      throw new Error(`The ${profile} profile has no ${group} tools to turn on`);
    }
    if (on) groups.add(group);
    else groups.delete(group);
  }
  const next = [...groups].sort();
  if (next.join("\n") === (meta.toolGroups ?? []).join("\n")) return;
  if (next.length === 0) delete meta.toolGroups;
  else meta.toolGroups = next;
  await setProfile(tx, id, profile, profiles);
  for (const cobot of await liveCobots(tx, id)) {
    await setProfile(tx, cobot.id, profileOf(await tx.doc(ConversationMeta, cobot.id)), profiles);
  }
}
