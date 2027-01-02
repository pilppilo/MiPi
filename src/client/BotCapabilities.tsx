/**
 * "What it can do" (MIPI-228): a bot's tools in plain words, in a box that is closed at first and says it in one line.
 * Open, each thing it can do is a row, and its tools' names are one tap further. What is off for the bot is named last,
 * with the way to its setting.
 */
import type { ConversationSummary, Options } from "../protocol.ts";
import { capabilitiesOf, type CapabilityId, toolName, toolSummary } from "./names.ts";
import type { ConversationSnapshot } from "./session/session-state.ts";
import { ICONS } from "./settings-ui.tsx";

const PATHS: Readonly<Record<CapabilityId | "other", string>> = {
  web: "M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17M3.5 12h17M12 3.5c5 5.5 5 11.5 0 17M12 3.5c-5 5.5-5 11.5 0 17",
  memory: "M6 4h12v16l-6-4-6 4z",
  reminders: "M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15zM10 21h4",
  logins: "M8.5 11.5a4 4 0 1 0 0 8a4 4 0 1 0 0-8M11.5 12.5L19.5 4.5M16 8l2.5 2.5",
  services: "M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v4",
  plans: "M4 6.5l1.5 1.5L8 5M11 6.5h9M4 12.5L5.5 14 8 11M11 12.5h9M4 18.5L5.5 20 8 17M11 18.5h9",
  cobots:
    "M9 5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7M3 19.5c.5-4 3-5.5 6-5.5s5.5 1.5 6 5.5M16 5.5a3.5 3.5 0 0 1 0 6M18 14.5c2 .8 3 2.5 3.3 5",
  browser: ICONS.browser,
  bots: ICONS.models,
  computers: ICONS.computers,
  setup: "M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17M12 11v5M12 8h.01",
  other: "M5 12h.01M12 12h.01M19 12h.01",
};

const Opens = () => (
  <svg className="can-do-chevron" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M6 9.5l6 6 6-6" />
  </svg>
);

/** How many things the closed box names before "2 more". */
const NAMED = 4;

/** "Web, memory, reminders, logins, 2 more". */
function summaryLine(parts: readonly string[]): string {
  const shown = parts.length <= NAMED + 1 ? parts : parts.slice(0, NAMED);
  const line = [
    ...shown,
    ...(shown.length < parts.length ? [`${parts.length - shown.length} more`] : []),
  ].join(", ");
  return line.slice(0, 1).toUpperCase() + line.slice(1);
}

/** Something a bot could do that the owner has off for it, and the way to turn it on. */
export interface OffCapability {
  readonly label: string;
  readonly onOpen: () => void;
}

/**
 * What is off for this bot: the computers' tool group, the one opt-in group there is. A cobot has its bot's. A side chat
 * can't have one, nor can a bot that only chats, and an agent without Computers offers none.
 */
export function computersOff(
  summary: ConversationSummary,
  conversations: readonly ConversationSummary[],
  capabilities: ReadonlySet<string>,
): boolean {
  if (!capabilities.has("computers") || !capabilities.has("bot.toolGroups")) return false;
  if (summary.profile === "empty" || summary.archivedAt !== undefined) return false;
  const holder =
    summary.kind === "cobot" ? conversations.find(({ id }) => id === summary.bot) : summary;
  if (holder?.kind !== "main" && holder?.kind !== "bot") return false;
  return holder.toolGroups?.includes("computers") !== true;
}

export function BotCapabilities({
  conversation,
  options,
  off = [],
}: {
  readonly conversation: ConversationSnapshot;
  readonly options: Options | undefined;
  readonly off?: readonly OffCapability[];
}) {
  const given = conversation.agent?.tools;
  // An older agent, or a chat with no list of its own: only what it leaves out is known.
  if (given === undefined || !Array.isArray(given)) {
    const removed =
      given === undefined ? [] : (given as { readonly remove: readonly string[] }).remove;
    return (
      <div className="can-do">
        <h3>What it can do</h3>
        <p>
          {removed.length === 0
            ? "The usual tools"
            : `The usual tools, except ${removed.map((id) => toolName(id, options)).join(", ")}`}
        </p>
      </div>
    );
  }
  const tools: readonly string[] = given;
  if (tools.length === 0) {
    return (
      <div className="can-do">
        <h3>What it can do</h3>
        <p>Only chats</p>
      </div>
    );
  }
  const { groups, other } = capabilitiesOf(tools);
  const rows = [
    ...groups,
    ...(other.length === 0
      ? []
      : [
          {
            id: "other" as const,
            label: "Other tools",
            detail: other.map((id) => toolName(id, options)).join(", "),
            short: "other tools",
            tools: other,
          },
        ]),
  ];
  return (
    <details className="can-do">
      <summary>
        <span>
          <strong>What it can do</strong>
          <small>{summaryLine(rows.map(({ short }) => short))}</small>
        </span>
        <Opens />
      </summary>
      {rows.map(({ id, label, detail, tools: names }) => (
        <details key={id} className="can-do-row">
          <summary>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d={PATHS[id]} />
            </svg>
            <span>
              {label}
              <small>{detail}</small>
            </span>
            <Opens />
          </summary>
          <ul aria-label="Tools">
            {names.map((tool) => (
              <li key={tool} title={tool}>
                <strong>{toolName(tool, options)}</strong>
                {toolSummary(tool, options) === undefined
                  ? null
                  : ` · ${toolSummary(tool, options)}`}
              </li>
            ))}
          </ul>
        </details>
      ))}
      {off.map(({ label, onOpen }) => (
        <p key={label} className="can-do-off">
          <span>Off: {label}</span>
          <button type="button" aria-label={`Set up ${label}`} onClick={onOpen}>
            Set up
          </button>
        </p>
      ))}
    </details>
  );
}
