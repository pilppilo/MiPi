/**
 * The web list of bots (COD-197): which conversations it shows, what each is doing, and which have something unread.
 * Pure functions over the session's summaries and activity graph, so the sidebar only draws them.
 */
import type {
  ApprovalSummary,
  ConversationSummary,
  TaskGraph,
  TaskGraphNode,
} from "../../protocol.ts";
import type { Platform, PlatformStorage } from "./platform.ts";

/**
 * What the sidebar lists (MIPI-136): MiPi first, then purpose bots, each with the live cobots it made (`cobots`, by bot,
 * oldest first), then the owner's side chats on their own, oldest first. Helpers (a tool's subagents) aren't listed:
 * the Workbench shows their work, and they still roll up to their bot (`conversationBranch`).
 */
export function listedBots(conversations: readonly ConversationSummary[]): {
  readonly main: ConversationSummary | undefined;
  readonly bots: readonly ConversationSummary[];
  readonly cobots: ReadonlyMap<number, readonly ConversationSummary[]>;
  readonly sideChats: readonly ConversationSummary[];
} {
  const byId = (left: ConversationSummary, right: ConversationSummary): number =>
    left.id - right.id;
  const roots = conversations.filter(
    ({ archivedAt, owner }) => archivedAt === undefined && owner === undefined,
  );
  const cobots = new Map<number, ConversationSummary[]>();
  for (const summary of roots.filter(({ kind }) => kind === "cobot").sort(byId)) {
    if (summary.bot === undefined) continue;
    const siblings = cobots.get(summary.bot);
    if (siblings === undefined) cobots.set(summary.bot, [summary]);
    else siblings.push(summary);
  }
  return {
    main: roots.find(({ kind }) => kind === "main"),
    bots: roots.filter(({ kind }) => kind === "bot").sort(byId),
    cobots,
    sideChats: roots.filter(({ kind }) => kind === "chat").sort(byId),
  };
}

function sidebarParent(summary: ConversationSummary | undefined): number | undefined {
  return summary?.owner?.conversationId ?? (summary?.kind === "cobot" ? summary.bot : undefined);
}

/** The sidebar row itself and each of its ancestors. */
export function conversationBranch(
  summaries: ReadonlyMap<number, ConversationSummary>,
  id: number,
): ReadonlySet<number> {
  const branch = new Set([id]);
  let parent = sidebarParent(summaries.get(id));
  while (parent !== undefined) {
    if (branch.has(parent)) return new Set([id]);
    branch.add(parent);
    parent = sidebarParent(summaries.get(parent));
  }
  return branch;
}

export function unreadByBot(
  conversations: readonly ConversationSummary[],
  unread: ReadonlySet<number>,
): ReadonlySet<number> {
  const summaries = new Map(conversations.map((summary) => [summary.id, summary]));
  const result = new Set<number>();
  for (const id of unread) {
    const branch = conversationBranch(summaries, id);
    if ([...branch].some((parent) => summaries.get(parent)?.archivedAt !== undefined)) continue;
    for (const parent of branch) result.add(parent);
  }
  return result;
}

/** Mark both the conversation asking for approval and its parents in the drawer. */
export function approvalsByBot(
  conversations: readonly ConversationSummary[],
  approvals: readonly Pick<ApprovalSummary, "conversationId">[],
): ReadonlySet<number> {
  return unreadByBot(conversations, new Set(approvals.map(({ conversationId }) => conversationId)));
}

/**
 * How many conversations wait for the owner (MIPI-133): unread, or asking for an approval, each counted once, with
 * archived branches left out. Unread counts only for bots and cobots: a subagent's conversation (every history search
 * makes one) is the bot's own work, and would stay unread until opened. An approval counts wherever it is asked.
 */
export function waitingCount(
  conversations: readonly ConversationSummary[],
  unread: ReadonlySet<number>,
  approvals: readonly Pick<ApprovalSummary, "conversationId">[],
): number {
  const summaries = new Map(conversations.map((summary) => [summary.id, summary]));
  const waiting = new Set(approvals.map(({ conversationId }) => conversationId));
  for (const id of unread) if (summaries.get(id)?.kind !== undefined) waiting.add(id);
  return [...waiting].filter((id) =>
    [...conversationBranch(summaries, id)].every(
      (parent) => summaries.get(parent)?.archivedAt === undefined,
    ),
  ).length;
}

/** Shows that count on the app's icon and in the window's title. */
export function showWaiting(
  platform: Pick<Platform, "setBadge" | "setTitle">,
  count: number,
): void {
  platform.setBadge?.(count);
  // The app's name first: an installed window then shows this alone, not "MiPi - (2) MiPi".
  platform.setTitle?.(count === 0 ? "MiPi" : `MiPi (${count})`);
}

/** Approvals for this bot, including its cobots' and helpers'. */
export function approvalsForBot(
  conversations: readonly ConversationSummary[],
  approvals: readonly ApprovalSummary[],
  botId: number,
): readonly ApprovalSummary[] {
  const summaries = new Map(conversations.map((summary) => [summary.id, summary]));
  return approvals.filter(({ conversationId }) =>
    conversationBranch(summaries, conversationId).has(botId),
  );
}

/**
 * The conversation a task works for: its own, or (for one whose conversation the list hasn't got, a subagent's) its
 * owner's, up the owner chain. Guarded, so a malformed graph can't loop.
 */
function listedConversationOf(
  summaries: ReadonlyMap<number, ConversationSummary>,
  tasks: Readonly<Record<string, TaskGraphNode>>,
  task: TaskGraphNode,
): number {
  const seen = new Set<string>();
  let current: TaskGraphNode | undefined = task;
  while (current !== undefined && !summaries.has(current.conversationId)) {
    seen.add(String(current.id));
    const owner: string | undefined =
      current.owner === undefined ? undefined : String(current.owner);
    current = owner === undefined || seen.has(owner) ? undefined : tasks[owner];
  }
  return (current ?? task).conversationId;
}

/** What a bot is doing: working (a task pending, running or finishing), or waiting on others. */
export type BotActivity = "running" | "waiting";

/**
 * Each bot's activity, its subagents' and their tasks' rolled up to it. A sleeping task (a reminder waiting for its
 * time) isn't activity, and working outranks waiting. Owner chains are followed with a guard, so a malformed graph
 * can't loop.
 */
export function activityByBot(
  conversations: readonly ConversationSummary[],
  activity: TaskGraph | undefined,
): ReadonlyMap<number, BotActivity> {
  const summaries = new Map(conversations.map((summary) => [summary.id, summary]));
  const tasks = activity?.tasks ?? {};
  const conversationOf = (task: TaskGraphNode): number =>
    listedConversationOf(summaries, tasks, task);
  const result = new Map<number, BotActivity>();
  for (const task of Object.values(tasks)) {
    const state = taskActivity(task);
    if (state === undefined) continue;
    for (const id of conversationBranch(summaries, conversationOf(task))) {
      if (state === "running" || result.get(id) === undefined) result.set(id, state);
    }
  }
  return result;
}

/**
 * The tasks working for one bot (Workbench, COD-249): its own, its cobots' and its subagents', followed up owner chains
 * the same way `activityByBot` rolls them up. Oldest first.
 */
export function tasksOfBot(
  conversations: readonly ConversationSummary[],
  activity: TaskGraph | undefined,
  bot: number,
): readonly TaskGraphNode[] {
  const summaries = new Map(conversations.map((summary) => [summary.id, summary]));
  const tasks = activity?.tasks ?? {};
  const conversationOf = (task: TaskGraphNode): number =>
    listedConversationOf(summaries, tasks, task);
  return Object.values(tasks)
    .filter((task) => conversationBranch(summaries, conversationOf(task)).has(bot))
    .sort((left, right) => left.id - right.id);
}

function taskActivity(task: TaskGraphNode): BotActivity | undefined {
  switch (task.state.status) {
    case "pending":
    case "running":
    case "completing":
      return "running";
    case "waiting":
      return "waiting";
    case "sleeping":
      return undefined;
    default: {
      const _: never = task.state;
      return undefined;
    }
  }
}

/**
 * What this browser has read: each conversation's newest entry read, and whether it has seen a session yet (`seeded`).
 */
export type LastRead = {
  readonly seeded: boolean;
  readonly entries: Readonly<Record<string, number>>;
};

export const NOTHING_READ: LastRead = { seeded: false, entries: {} };

/**
 * `lastRead` brought up to date. The first time a browser sees the session's conversations, it takes them all as
 * read to their newest entry, so a new browser starts with no dots and only what arrives after shows one. After that, a
 * conversation it never read (a bot made since) is unread from its first entry. The open conversation is always read
 * to its newest. Returns `lastRead` itself when nothing changes.
 */
export function advanceLastRead(
  lastRead: LastRead,
  conversations: readonly ConversationSummary[],
  activeConversationId: number | undefined,
): LastRead {
  if (conversations.length === 0) return lastRead;
  let entries: Record<string, number> | undefined;
  for (const { id, latestEntryId } of conversations) {
    if (latestEntryId === undefined) continue;
    const known = lastRead.entries[String(id)];
    const read = id === activeConversationId || !lastRead.seeded;
    if (read && known !== latestEntryId) {
      entries ??= { ...lastRead.entries };
      entries[String(id)] = latestEntryId;
    }
  }
  if (entries === undefined && lastRead.seeded) return lastRead;
  return { seeded: true, entries: entries ?? lastRead.entries };
}

/** The conversations with an entry newer than the one last read. */
export function unreadIds(
  lastRead: LastRead,
  conversations: readonly ConversationSummary[],
): ReadonlySet<number> {
  const unread = new Set<number>();
  if (!lastRead.seeded) return unread;
  for (const { id, latestEntryId } of conversations) {
    if (latestEntryId !== undefined && latestEntryId > (lastRead.entries[String(id)] ?? 0)) {
      unread.add(id);
    }
  }
  return unread;
}

/** Where a session's `LastRead` is kept (`Platform.storage`): this device only, so it can come back empty. */
export const lastReadKey = (sessionId: string): string => `mipi:last-read:${sessionId}`;

export function loadLastRead(storage: Pick<PlatformStorage, "get">, sessionId: string): LastRead {
  try {
    const raw = storage.get(lastReadKey(sessionId));
    if (raw === undefined) return NOTHING_READ;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return NOTHING_READ;
    const { seeded, entries } = parsed as { seeded?: unknown; entries?: unknown };
    if (seeded !== true || typeof entries !== "object" || entries === null) return NOTHING_READ;
    return {
      seeded: true,
      entries: Object.fromEntries(
        Object.entries(entries).filter(
          (entry): entry is [string, number] =>
            typeof entry[1] === "number" && Number.isSafeInteger(entry[1]),
        ),
      ),
    };
  } catch {
    return NOTHING_READ;
  }
}

export function saveLastRead(
  storage: Pick<PlatformStorage, "set">,
  sessionId: string,
  lastRead: LastRead,
): void {
  // Storage full or off: the platform drops the write, and the dots just don't survive a reload.
  storage.set(lastReadKey(sessionId), JSON.stringify(lastRead));
}

/** One row of Settings → Archived (COD-201). */
export type ArchivedEntry = {
  readonly summary: ConversationSummary;
  /** What it is: a purpose bot, one of its cobots, a side chat, or a chat from before bots. */
  readonly kind: "bot" | "cobot" | "chat" | "earlier";
  /** What the row shows under its name: a bot's or cobot's purpose, or a chat's first line (its title). */
  readonly detail: string | undefined;
  /** Why Restore is off, when it is: a cobot comes back only with its bot. */
  readonly restoreHint: string | undefined;
};

/**
 * The archived bots, each with its archived cobots, newest first, then cobots archived alone, then side chats (MIPI-136),
 * then the chats from before bots, each newest first.
 */
export function archivedEntries(
  conversations: readonly ConversationSummary[],
): readonly ArchivedEntry[] {
  const archived = conversations.filter(
    ({ archivedAt, owner }) => archivedAt !== undefined && owner === undefined,
  );
  const newest = (left: ConversationSummary, right: ConversationSummary): number =>
    (right.archivedAt ?? 0) - (left.archivedAt ?? 0) || right.id - left.id;
  const cobotsOf = (bot: number) =>
    archived.filter(({ kind, bot: parent }) => kind === "cobot" && parent === bot).sort(newest);
  const cobotEntry = (summary: ConversationSummary): ArchivedEntry => ({
    summary,
    kind: "cobot",
    // What its bot made it for (MIPI-136); a cobot has no title.
    detail: summary.purpose ?? summary.title,
    restoreHint: restoreHintFor(summary, conversations),
  });
  const entries: ArchivedEntry[] = [];
  const listed = new Set<number>();
  for (const bot of archived.filter(({ kind }) => kind === "bot").sort(newest)) {
    entries.push({ summary: bot, kind: "bot", detail: bot.purpose, restoreHint: undefined });
    listed.add(bot.id);
    for (const cobot of cobotsOf(bot.id)) {
      entries.push(cobotEntry(cobot));
      listed.add(cobot.id);
    }
  }
  // A cobot archived on its own (COD-233) under a live bot, MiPi's included. One under an archived bot is listed above.
  for (const cobot of archived
    .filter(({ kind, id }) => kind === "cobot" && !listed.has(id))
    .sort(newest)) {
    entries.push(cobotEntry(cobot));
  }
  for (const chat of archived.filter(({ kind }) => kind === "chat").sort(newest)) {
    entries.push({ summary: chat, kind: "chat", detail: chat.title, restoreHint: undefined });
  }
  for (const chat of archived.filter(({ kind }) => kind === undefined).sort(newest)) {
    entries.push({ summary: chat, kind: "earlier", detail: chat.title, restoreHint: undefined });
  }
  return entries;
}

/**
 * Why an archived conversation can't be restored from here, or undefined when it can: a cobot archived with its bot
 * comes back with the bot, never alone (the agent refuses the same way).
 */
export function restoreHintFor(
  summary: ConversationSummary | undefined,
  conversations: readonly ConversationSummary[],
): string | undefined {
  if (summary?.archivedAt === undefined || summary.kind !== "cobot") return undefined;
  const parent = conversations.find(({ id }) => id === summary.bot);
  // The agent refuses a cobot with no bot to come back under, too.
  if (parent === undefined) return "Its bot is missing.";
  return parent.archivedAt === undefined ? undefined : `Restore ${parent.name ?? "its bot"} first.`;
}

/**
 * What the web asks before archiving a live bot, cobot (COD-233) or side chat (MIPI-136), or undefined for one it can't
 * archive: MiPi, an archived one, a chat from before bots, a subagent. A bot's live cobots go with it; a cobot or a side
 * chat goes alone.
 */
export function archivePrompt(
  summary: ConversationSummary | undefined,
  conversations: readonly ConversationSummary[],
): string | undefined {
  if (summary === undefined || summary.archivedAt !== undefined || summary.owner !== undefined) {
    return undefined;
  }
  switch (summary.kind) {
    case "bot": {
      const name = summary.name ?? "this bot";
      const cobots = conversations.filter(
        ({ kind, bot, archivedAt }) =>
          kind === "cobot" && bot === summary.id && archivedAt === undefined,
      ).length;
      const withCobots =
        cobots === 0 ? "" : ` and its ${cobots === 1 ? "cobot" : `${cobots} cobots`}`;
      return `Archive ${name}${withCobots}? It stops working and keeps everything; restore it from Settings → Archived.`;
    }
    case "cobot":
      return `Archive ${summary.name === undefined ? "this cobot" : `the cobot ${summary.name}`}? Its bot keeps working; restore it from Settings → Archived.`;
    case "chat":
      return `Archive ${summary.name === undefined ? "this side chat" : `the side chat ${summary.name}`}? Restore it from Settings → Archived.`;
    case "main":
    case undefined:
      return undefined;
    default: {
      const _: never = summary.kind;
      return undefined;
    }
  }
}
