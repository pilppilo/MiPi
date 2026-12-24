/**
 * Tool profiles. MiPi has no built-in tools: a conversation gets exactly the tools of its profile, stored per
 * conversation like the model and set by the channel that created it. Every tool is opt-in.
 *
 * This is the mechanism; the table of which tool each profile offers lives beside the built-in extensions
 * (`src/extensions/profiles.ts`), so core names no tool. A profile only offers tools an installed extension registers,
 * and a conversation only sees those of the extensions it has selected: Pi Durable drops the rest of the stored names.
 *
 * Never add codemode, tool search or Pi Durable's `CodingTools` extension. Its single tools may be offered only as the
 * owner's computers' tools, wrapped, in their opt-in tool group (AGENTS.md, "No default tools").
 */
import type { BotKind } from "./conversations.ts";
import type { ToolRegistration } from "./pi/durable.ts";
import { isToolGroupId } from "../protocol.ts";

export const PROFILE_NAMES = ["default", "empty", "pidu", "main"] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

export interface ProfileEntry {
  /** One line for pickers. */
  readonly description: string;
  readonly label?: string;
  /** Tool names offered to every conversation on this profile, in the order they are offered. */
  readonly tools: readonly string[];
  /**
   * More tool names, offered after `tools` only to a conversation that acts for a bot (`actsForBot`: MiPi, a purpose
   * bot or a cobot, MIPI-136): tools that use the bot's own grants, such as the vault's. A side chat, a chat from before
   * bots and a fork act for no bot, so they are never offered these.
   */
  readonly botScopedTools?: readonly string[];
  /**
   * More tool names, offered last and only to a purpose bot (kind `bot`) on this profile (COD-233): tools about the bot
   * itself, such as its cobots, that its cobots and side chats on the same profile would only see refused.
   */
  readonly botTools?: readonly string[];
  /**
   * Opt-in tool groups (MIPI-153), by id: tool names offered last, in id order, only to a conversation whose bot turned
   * the group on (`ConversationMetaState.toolGroups`: MiPi or a purpose bot for itself, a cobot through its bot). Off
   * for every bot until the owner turns it on, so a new group never reaches a conversation on its own. The ids are the
   * extensions' to name; core only checks that a profile declares the one asked for.
   */
  readonly toolGroups?: Readonly<Record<string, readonly string[]>>;
}

/** Every profile's description and tool names: plain data, supplied by the composition root. */
export type ProfileTable = Readonly<Record<ProfileName, ProfileEntry>>;

export const DEFAULT_PROFILE: ProfileName = "default";

/** The main bot's profile (COD-197): MiPi alone runs on it, so no other conversation may be switched to it. */
export const MAIN_PROFILE: ProfileName = "main";

/** The relay's profile before bots: its chats from then still read it, but no conversation newly takes it. */
export const RELAY_PROFILE: ProfileName = "pidu";

/**
 * The profiles a picker offers (web, Telegram's `/profile`): not `main` (MiPi's alone), nor `pidu`, which stays only so
 * the relay's chats from before bots, now archived, still read their profile (COD-197).
 */
export const PICKABLE_PROFILES: readonly ProfileName[] = PROFILE_NAMES.filter(
  (name) => name !== MAIN_PROFILE && name !== RELAY_PROFILE,
);

/**
 * Whether a conversation of this kind acts for a bot (MIPI-136): MiPi and a purpose bot for themselves, a cobot for its
 * bot. Only these are offered bot-scoped tools (`ProfileEntry.botScopedTools`) and match vault grants (`resolveBotId`).
 */
export function actsForBot(kind: BotKind | undefined): boolean {
  switch (kind) {
    case "main":
    case "bot":
    case "cobot":
      return true;
    case "chat":
    case undefined:
      return false;
    default: {
      const _: never = kind;
      return false;
    }
  }
}

/** Every kind a conversation can be, the kindless (a chat from before bots, a fork, a subagent's) included. */
const KINDS: readonly (BotKind | undefined)[] = [undefined, "chat", "cobot", "bot", "main"];

export function isProfileName(value: unknown): value is ProfileName {
  return typeof value === "string" && (PROFILE_NAMES as readonly string[]).includes(value);
}

/** The profile a var names (`MIPI_PROFILE`), or the default when it is unset or unknown. */
export function profileOrDefault(value: string | undefined): ProfileName {
  return isProfileName(value) && value !== MAIN_PROFILE ? value : DEFAULT_PROFILE;
}

/**
 * The profile table against the tools the installed extensions register. A tool that writes outside MiPi
 * (`writesOutside`) may be offered outside `main` only if core decides its calls (`action`, MIPI-198) or it asks the
 * owner first (`approval`, COD-173): a purpose bot or a plain chat can then use it, but never make an outside change
 * nobody weighed. A table that breaks this refuses
 * to compose, so the agent doesn't open with it.
 */
export class Profiles {
  readonly #table: ProfileTable;
  readonly #tools: ReadonlyMap<string, ToolRegistration>;

  constructor(table: ProfileTable, tools: ReadonlyMap<string, ToolRegistration>) {
    this.#table = table;
    this.#tools = tools;
    for (const name of PROFILE_NAMES) {
      for (const id of this.groupsOf(name)) {
        if (!isToolGroupId(id)) throw new Error(`Profile "${name}" declares tool group "${id}"`);
      }
    }
    for (const name of PROFILE_NAMES) {
      if (name === MAIN_PROFILE) continue;
      // Every group on: a group's tools must keep the rule too.
      const groups = this.groupsOf(name);
      for (const tool of KINDS.flatMap((kind) => this.toolsFor(name, kind, groups))) {
        if (
          tool.writesOutside === true &&
          tool.approval === undefined &&
          tool.action === undefined
        ) {
          throw new Error(
            `Profile "${name}" offers "${tool.name}", which writes outside MiPi without asking the owner first`,
          );
        }
      }
    }
  }

  label(profile: ProfileName): string | undefined {
    return this.#table[profile].label;
  }

  description(profile: ProfileName): string {
    return this.#table[profile].description;
  }

  /** The opt-in tool groups `profile` declares, sorted: what a bot on it may turn on. */
  groupsOf(profile: ProfileName): readonly string[] {
    return Object.keys(this.#table[profile].toolGroups ?? {}).sort();
  }

  /**
   * The tools a conversation of `kind` on `profile` is offered: the profile's own, then its bot-scoped ones for a
   * conversation that acts for a bot, then its bot tools for a purpose bot, then the tools of each group turned on
   * (`groups`, its bot's: `toolGroupsOf`) that the profile declares, in id order. The only place profiles become tool
   * registrations.
   */
  toolsFor(
    profile: ProfileName,
    kind?: BotKind,
    groups: readonly string[] = [],
  ): ToolRegistration[] {
    const entry = this.#table[profile];
    const on = new Set(actsForBot(kind) ? groups : []);
    const names = [
      ...entry.tools,
      ...(actsForBot(kind) ? (entry.botScopedTools ?? []) : []),
      ...(kind === "bot" ? (entry.botTools ?? []) : []),
      ...this.groupsOf(profile).flatMap((id) => (on.has(id) ? (entry.toolGroups?.[id] ?? []) : [])),
    ];
    return names.flatMap((name) => {
      const tool = this.#tools.get(name);
      return tool === undefined ? [] : [tool];
    });
  }

  /**
   * Every profile's tool names, each group's too, in one string: a different one means some conversation may need new
   * tools.
   */
  digest(): string {
    const names = (tools: readonly ToolRegistration[]) => tools.map((tool) => tool.name);
    return JSON.stringify(
      PROFILE_NAMES.map((name) => [
        name,
        ...KINDS.map((kind) => names(this.toolsFor(name, kind))),
        ...this.groupsOf(name).map((id) => [id, ...names(this.toolsFor(name, "bot", [id]))]),
      ]),
    );
  }
}
