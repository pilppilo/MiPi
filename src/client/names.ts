/**
 * What the web door calls things (COD-244): plain names for the agent's tools, profiles and models, in place of their
 * ids (`web_fetch`, `default`, `opencode-go/…`). Presentation only: the ids stay what the agent and the wire use, and
 * an id this list doesn't know is shown readably (`search_history` → "Search history"), never hidden. When the agent
 * sends a label of its own in `options.list` (COD-247, COD-273), that label replaces these.
 */
import {
  type Choice,
  type ConversationSummary,
  type Options,
  ROOT_CONVERSATION_ID,
} from "../protocol.ts";
import { modelOptions } from "./models-settings.ts";

/** The agent's own label for a tool or profile, if it sent one. */
const agentLabel = (choices: readonly Choice[] | undefined, id: string): string | undefined => {
  const label = choices?.find((choice) => choice.id === id)?.label?.trim();
  return label === undefined || label.length === 0 ? undefined : label;
};

/** The agent's description of a tool (`options.tools[].name`), if it sent one. */
const agentDescription = (options: Options | undefined, id: string): string | undefined => {
  const description = modelOptions(options)
    ?.tools.find((choice) => choice.id === id)
    ?.name.trim();
  return description === undefined || description.length === 0 ? undefined : description;
};

/** A tool's name for the owner, and a line on what it lets the bot do. */
interface Named {
  readonly label: string;
  readonly summary: string;
}

const TOOLS: Readonly<Record<string, Named>> = {
  schedule: { label: "Reminders", summary: "Set reminders and repeating tasks" },
  search_history: { label: "Past chats", summary: "Look back through earlier conversations" },
  remember: { label: "Remember", summary: "Keep a fact or a preference for later" },
  forget: { label: "Forget", summary: "Drop something it was asked to remember" },
  web_fetch: { label: "Web pages", summary: "Open and read a web page" },
  browser_open: { label: "Open web pages", summary: "Open a page in MiPi's cloud browser" },
  browser_snapshot: { label: "Read web pages", summary: "Read the page open in the cloud browser" },
  browser_click: {
    label: "Click on pages",
    summary: "Click a link or button in the cloud browser",
  },
  browser_type: { label: "Type on pages", summary: "Fill in a field in the cloud browser" },
  browser_screenshot: {
    label: "Page screenshots",
    summary: "See the cloud browser's page as an image",
  },
  browser_ask_owner: {
    label: "Ask for help in the browser",
    summary: "Hand the cloud browser to you for a step only you can do",
  },
  browser_sign_in: {
    label: "Sign in in the browser",
    summary: "Sign in to a site in the cloud browser with a vault login",
  },
  read: { label: "Read computer files", summary: "Read a file on your computer" },
  edit: { label: "Edit computer files", summary: "Change a file on your computer" },
  write: { label: "Write computer files", summary: "Write a file on your computer" },
  bash: { label: "Run commands", summary: "Run a command on your computer" },
  powershell: {
    label: "Run PowerShell commands",
    summary: "Run a PowerShell command on your computer",
  },
  vault_request_secret: { label: "Missing secret", summary: "Ask the owner for a Vault secret" },
  vault_list: { label: "Available secrets", summary: "See which vault secrets this bot may use" },
  secret_get: {
    label: "Read with a secret",
    summary: "Read from a site allowed by a vault secret",
  },
  secret_request: {
    label: "Send with a secret",
    summary: "Send an approved request to a site allowed by a vault secret",
  },
  create_bot: { label: "Make bots", summary: "Start a new bot with its own purpose" },
  bind_door: { label: "Connect channels", summary: "Point Telegram or the relay at a bot" },
  message_bot: { label: "Message bots", summary: "Hand work to another bot" },
  list_bots: { label: "See bots", summary: "Check which bots exist and what they do" },
  archive_bot: { label: "Archive bots", summary: "Put an idle bot or cobot away" },
  // `archive_bot` before MIPI-183, which also stopped the work: older transcripts still hold it.
  stop_bot: { label: "Archive bots", summary: "Put a bot away and stop its work" },
  stop_bot_run: { label: "Stop bot work", summary: "Stop work it handed a bot and keep the bot" },
  create_cobot: {
    label: "Make cobots",
    summary: "Start a worker of its own, with its own purpose and its vault access",
  },
  message_cobot: { label: "Message cobots", summary: "Hand work to one of its cobots" },
  stop_cobot_run: {
    label: "Stop cobot work",
    summary: "Stop what one of its cobots is doing and keep the cobot",
  },
  list_cobots: { label: "See cobots", summary: "List the cobots it made" },
  archive_cobot: { label: "Archive cobots", summary: "Put one of its idle cobots away" },
};

const PROFILES: Readonly<Record<string, string>> = {
  default: "Everyday",
  empty: "Just chat",
  main: "MiPi's toolkit",
  pidu: "PiDu relay (earlier)",
};

/** `search_history` → "Search history": a readable name for an id this list doesn't know. */
export const readable = (id: string): string => {
  const words = id
    .replace(/[_.-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return words.length === 0 ? id : words[0]!.toUpperCase() + words.slice(1);
};

/** A tool's name: the agent's label first, then this list's, then its id made readable. */
export const toolName = (id: string, options?: Options): string =>
  agentLabel(modelOptions(options)?.tools, id) ?? TOOLS[id]?.label ?? readable(id);

/**
 * What a tool lets a bot do: this list's line first, since the agent's description is written for the model, then the
 * agent's description for a tool this list doesn't know.
 */
export const toolSummary = (id: string, options?: Options): string | undefined =>
  TOOLS[id]?.summary ?? agentDescription(options, id);

/** A profile's name: the agent's label first, then this list's, then its id made readable. */
export const profileName = (id: string, options?: Options): string =>
  agentLabel(options?.profiles, id) ?? PROFILES[id] ?? readable(id);

/** What a profile offers, as the agent describes it (`options.list`), if it does. */
export const profileSummary = (id: string, options: Options | undefined): string | undefined => {
  const description = options?.profiles.find((choice) => choice.id === id)?.name.trim();
  return description === undefined || description.length === 0 ? undefined : description;
};

/** A model as the picker names it (its catalog name), else its id without the provider. */
export const modelName = (modelId: string, options: Options | undefined): string =>
  options?.models.find(({ id }) => id === modelId)?.name ?? modelId.split("/").at(-1) ?? modelId;

const THINKING: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Light",
  medium: "Medium",
  high: "Deep",
  xhigh: "Deepest",
};

export const thinkingName = (level: string): string => THINKING[level] ?? readable(level);

const TASKS: Readonly<Record<string, string>> = {
  "pi.generation": "Answering",
  "pi.tool": "Using a tool",
  "pi.compaction": "Summarising the chat so far",
  "app.reminder": "Reminder",
  "app.deliver-scheduled-instruction": "Scheduled task",
  "app.proactive-record-run": "Wrapping up a scheduled run",
  "app.proactive-round-budget": "Checking today's budget",
  "app.approval": "Waiting for your answer",
};

/** A durable task's plain name (Workbench, COD-249): `pi.generation` → "Answering". */
export const taskName = (kind: string): string =>
  TASKS[kind] ?? readable(kind.replace(/^(pi|app)\./, ""));

/** What the web door calls a conversation: a bot by its name, anything else by what it is. */
export const conversationLabel = ({
  id,
  parent,
  owner,
  title,
  name,
}: ConversationSummary): string => {
  // A bot by its name, which the owner can change (MiPi's too): never a fixed string.
  if (name !== undefined) return name;
  if (owner !== undefined) return `Subagent (id: ${id}, owner: ${owner.conversationId})`;
  if (title !== undefined) return parent === undefined ? title : `${title} (fork)`;
  if (id === ROOT_CONVERSATION_ID) return "Main conversation";
  if (parent !== undefined) return `Fork (id: ${id}, from: ${parent.at})`;
  return "New conversation";
};
