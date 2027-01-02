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

/** What a bot can do, in plain words ("What it can do"), in the order it is listed. */
export type CapabilityId =
  | "web"
  | "memory"
  | "reminders"
  | "logins"
  | "services"
  | "plans"
  | "cobots"
  | "browser"
  | "bots"
  | "computers"
  | "setup";

export interface Capability {
  readonly id: CapabilityId;
  readonly label: string;
  readonly detail: string;
  /** For the box's one-line summary. */
  readonly short: string;
}

const CAPABILITIES: readonly Capability[] = [
  {
    id: "web",
    label: "Search and read the web",
    detail: "Finds pages and reads them",
    short: "web",
  },
  {
    id: "memory",
    label: "Remember things",
    detail: "Keeps facts, and looks back at past chats",
    short: "memory",
  },
  {
    id: "reminders",
    label: "Remind you",
    detail: "One-off reminders and repeating tasks",
    short: "reminders",
  },
  {
    id: "logins",
    label: "Use your logins",
    detail: "Only the Vault entries you allow for this bot",
    short: "logins",
  },
  {
    id: "services",
    label: "Use connected services",
    detail: "Works with the plugs you allow for this bot",
    short: "services",
  },
  {
    id: "plans",
    label: "Plan its work",
    detail: "Keeps a checklist for jobs of several steps",
    short: "plans",
  },
  {
    id: "cobots",
    label: "Make cobots",
    detail: "Splits a big job between workers of its own",
    short: "cobots",
  },
  {
    id: "browser",
    label: "Use a browser",
    detail: "Opens sites in the cloud browser and works on them",
    short: "browser",
  },
  {
    id: "bots",
    label: "Manage your bots",
    detail: "Makes bots, hands them work and puts them away",
    short: "bots",
  },
  {
    id: "computers",
    label: "Use your computers",
    detail: "Asks before it changes a file or runs a command",
    short: "computers",
  },
  {
    id: "setup",
    label: "Check its own setup",
    detail: "Tells you what is off for it, and where to turn it on",
    short: "setup",
  },
];

/** A tool's name for the owner, a line on what it lets the bot do, and what the bot is doing while it runs. */
interface Named {
  readonly label: string;
  readonly summary: string;
  /** After "is": "is reading web pages". */
  readonly doing: string;
  readonly group: CapabilityId;
  /** After "wants to", where the label isn't something one does. */
  readonly ask?: string;
}

const TOOLS: Readonly<Record<string, Named>> = {
  schedule: {
    label: "Reminders",
    summary: "Set reminders and repeating tasks",
    doing: "managing reminders",
    group: "reminders",
    ask: "set a reminder",
  },
  search_history: {
    label: "Past chats",
    summary: "Look back through earlier conversations",
    doing: "looking through past chats",
    group: "memory",
  },
  remember: {
    label: "Remember",
    summary: "Keep a fact or a preference for later",
    doing: "saving a memory",
    group: "memory",
  },
  forget: {
    label: "Forget",
    summary: "Drop something it was asked to remember",
    doing: "forgetting a memory",
    group: "memory",
  },
  update_plan: {
    label: "Plan",
    summary: "Keep a checklist of the steps it is working through",
    doing: "updating its plan",
    group: "plans",
    ask: "update its plan",
  },
  mipi_status: {
    label: "MiPi's setup",
    summary: "See what is off for it, and which version of MiPi this is",
    doing: "checking what is switched on",
    group: "setup",
    ask: "check MiPi's setup",
  },
  web_search: {
    label: "Web search",
    summary: "Look things up on the web",
    doing: "searching the web",
    group: "web",
  },
  web_fetch: {
    label: "Web pages",
    summary: "Open and read a web page",
    doing: "reading web pages",
    group: "web",
  },
  browser_open: {
    label: "Open web pages",
    summary: "Open a page in MiPi's cloud browser",
    doing: "opening a web page",
    group: "browser",
  },
  browser_snapshot: {
    label: "Read web pages",
    summary: "Read the page open in the cloud browser",
    doing: "reading a page in the browser",
    group: "browser",
  },
  browser_click: {
    label: "Click on pages",
    summary: "Click a link or button in the cloud browser",
    doing: "clicking on a web page",
    group: "browser",
  },
  browser_type: {
    label: "Type on pages",
    summary: "Fill in a field in the cloud browser",
    doing: "typing on a web page",
    group: "browser",
  },
  browser_screenshot: {
    label: "Page screenshots",
    summary: "See the cloud browser's page as an image",
    doing: "looking at a web page",
    group: "browser",
  },
  browser_ask_owner: {
    label: "Ask for help in the browser",
    summary: "Hand the cloud browser to you for a step only you can do",
    doing: "asking for your help in the browser",
    group: "browser",
  },
  browser_sign_in: {
    label: "Sign in in the browser",
    summary: "Sign in to a site in the cloud browser with a vault login",
    doing: "signing in to a site",
    group: "browser",
  },
  computer_list: {
    label: "See computers",
    summary: "See which of your computers it may use",
    doing: "checking your computers",
    group: "computers",
  },
  computer_files: {
    label: "Find computer files",
    summary: "List and search files on your computer",
    doing: "looking through files on your computer",
    group: "computers",
  },
  computer_use: {
    label: "Choose a computer",
    summary: "Pick the computer and folder it works in",
    doing: "choosing a computer to work on",
    group: "computers",
  },
  computer_folders: {
    label: "See computer folders",
    summary: "List folder names on your computer",
    doing: "looking at folders on your computer",
    group: "computers",
  },
  computer_setup: {
    label: "Help set up computers",
    summary: "Check a computer's setup and give you the install command",
    doing: "checking a computer's setup",
    group: "computers",
  },
  computer_add_folder: {
    label: "Add a computer folder",
    summary: "Ask you to allow one more folder on your computer",
    doing: "asking to add a folder",
    group: "computers",
  },
  read: {
    label: "Read computer files",
    summary: "Read a file on your computer",
    doing: "reading files on your computer",
    group: "computers",
  },
  edit: {
    label: "Edit computer files",
    summary: "Change a file on your computer",
    doing: "editing files on your computer",
    group: "computers",
  },
  write: {
    label: "Write computer files",
    summary: "Write a file on your computer",
    doing: "writing files on your computer",
    group: "computers",
  },
  bash: {
    label: "Run commands",
    summary: "Run a command on your computer",
    doing: "running commands on your computer",
    group: "computers",
  },
  powershell: {
    label: "Run PowerShell commands",
    summary: "Run a PowerShell command on your computer",
    doing: "running commands on your computer",
    group: "computers",
  },
  vault_list: {
    label: "Available secrets",
    summary: "See which vault secrets this bot may use",
    doing: "checking which secrets it may use",
    group: "logins",
  },
  vault_request_secret: {
    label: "Missing secret",
    summary: "Ask the owner for a Vault secret",
    doing: "asking you for a secret",
    group: "logins",
  },
  vault_request_login: {
    label: "Missing login",
    summary: "Ask you for a website login",
    doing: "asking you for a login",
    group: "logins",
  },
  secret_get: {
    label: "Read with a secret",
    summary: "Read from a site allowed by a vault secret",
    doing: "reading a site with a secret",
    group: "logins",
  },
  secret_request: {
    label: "Send with a secret",
    summary: "Send an approved request to a site allowed by a vault secret",
    doing: "sending a request with a secret",
    group: "logins",
  },
  plug_list: {
    label: "See connected services",
    summary: "See which connected services it may use",
    doing: "checking your connected services",
    group: "services",
  },
  plug_schema: {
    label: "Service details",
    summary: "Look up how a connected service's tools work",
    doing: "looking up how a service works",
    group: "services",
  },
  plug_call: {
    label: "Use a connected service",
    summary: "Use a tool of a connected service",
    doing: "using a connected service",
    group: "services",
  },
  plug_directory: {
    label: "Find services",
    summary: "Look up services you could connect",
    doing: "looking for services to connect",
    group: "services",
  },
  plug_add: {
    label: "Add a service",
    summary: "Connect a new service, once you say yes",
    doing: "adding a service",
    group: "services",
  },
  plug_connect: {
    label: "Sign in to a service",
    summary: "Start a connected service's sign-in, once you say yes",
    doing: "signing in to a service",
    group: "services",
  },
  plug_update: {
    label: "Change a service",
    summary: "Change a connected service's settings, once you say yes",
    doing: "changing a service's settings",
    group: "services",
  },
  plug_remove: {
    label: "Remove a service",
    summary: "Disconnect a service, once you say yes",
    doing: "removing a service",
    group: "services",
  },
  create_bot: {
    label: "Make bots",
    summary: "Start a new bot with its own purpose",
    doing: "making a bot",
    group: "bots",
  },
  bind_door: {
    label: "Connect channels",
    summary: "Point Telegram or the relay at a bot",
    doing: "connecting a channel",
    group: "bots",
  },
  message_bot: {
    label: "Message bots",
    summary: "Hand work to another bot",
    doing: "messaging a bot",
    group: "bots",
  },
  list_bots: {
    label: "See bots",
    summary: "Check which bots exist and what they do",
    doing: "checking your bots",
    group: "bots",
  },
  archive_bot: {
    label: "Archive bots",
    summary: "Put an idle bot or cobot away",
    doing: "archiving a bot",
    group: "bots",
  },
  // `archive_bot` before MIPI-183, which also stopped the work: older transcripts still hold it.
  stop_bot: {
    label: "Archive bots",
    summary: "Put a bot away and stop its work",
    doing: "archiving a bot",
    group: "bots",
  },
  stop_bot_run: {
    label: "Stop bot work",
    summary: "Stop work it handed a bot and keep the bot",
    doing: "stopping a bot's work",
    group: "bots",
  },
  create_cobot: {
    label: "Make cobots",
    summary: "Start a worker of its own, with its own purpose and its vault access",
    doing: "making a cobot",
    group: "cobots",
  },
  message_cobot: {
    label: "Message cobots",
    summary: "Hand work to one of its cobots",
    doing: "messaging a cobot",
    group: "cobots",
  },
  stop_cobot_run: {
    label: "Stop cobot work",
    summary: "Stop what one of its cobots is doing and keep the cobot",
    doing: "stopping a cobot's work",
    group: "cobots",
  },
  list_cobots: {
    label: "See cobots",
    summary: "List the cobots it made",
    doing: "checking its cobots",
    group: "cobots",
  },
  archive_cobot: {
    label: "Archive cobots",
    summary: "Put one of its idle cobots away",
    doing: "archiving a cobot",
    group: "cobots",
  },
};

/** The tools this list names, for the test that pins it to the profiles. */
export const namedTool = (id: string): Named | undefined =>
  Object.hasOwn(TOOLS, id) ? TOOLS[id] : undefined;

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
  agentLabel(modelOptions(options)?.tools, id) ?? namedTool(id)?.label ?? readable(id);

/**
 * What a tool lets a bot do: this list's line first, since the agent's description is written for the model, then the
 * agent's description for a tool this list doesn't know.
 */
export const toolSummary = (id: string, options?: Options): string | undefined =>
  namedTool(id)?.summary ?? agentDescription(options, id);

/** What a bot does while it runs `id`, after "is": this list's phrase, else "using" and the tool's name. */
export const toolDoing = (id: string, options?: Options): string =>
  namedTool(id)?.doing ?? `using ${toolName(id, options)}`;

/** What a bot asks to do with `id`, after "wants to". */
export const toolAsk = (id: string, options?: Options): string =>
  namedTool(id)?.ask ?? toolName(id, options).toLowerCase();

/** A bot's tools by what they let it do, in the list's order. A tool in no group comes last, so none is hidden. */
export function capabilitiesOf(tools: readonly string[]): {
  readonly groups: readonly (Capability & { readonly tools: readonly string[] })[];
  readonly other: readonly string[];
} {
  return {
    groups: CAPABILITIES.map((capability) => ({
      ...capability,
      tools: tools.filter((id) => namedTool(id)?.group === capability.id),
    })).filter((group) => group.tools.length > 0),
    other: tools.filter((id) => namedTool(id) === undefined),
  };
}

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
