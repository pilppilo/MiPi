/**
 * Which tools each profile offers (the mechanism is `src/agent/profiles.ts`). Every tool is opt-in: a new tool reaches
 * a conversation only once it is named here, in the same PR as the change to `test/profiles.test.ts`. A name no
 * installed extension registers offers nothing.
 */
import type { ProfileTable } from "../agent/profiles.ts";

const EVERYDAY = [
  "schedule",
  "search_history",
  "remember",
  "forget",
  "web_fetch",
  // MIPI-145: optional; offers nothing in a build without the web-search extension.
  "web_search",
  // MIPI-174: a plan of the chat's own work. It changes nothing outside the chat.
  "update_plan",
  // MIPI-237: what is off for this chat, and MiPi's version. It changes nothing.
  "mipi_status",
] as const;

const VAULT = [
  "vault_list",
  "secret_get",
  "secret_request",
  "vault_request_secret",
  "vault_request_login",
] as const;

/** Plugs (MIPI-139): a bot's remote services, bot-scoped like the vault, since a plug may sign in with a secret. */
const PLUG_TOOLS = ["plug_list", "plug_schema", "plug_call"] as const;

/**
 * The browser (MIPI-118): MiPi only, for now. `browser_open`, `browser_click` and `browser_type` can change things on
 * sites and run without a card in a clean chat. Once the chat holds private data, opening goes only to an address MiPi
 * has seen (MIPI-202) and typing asks first (MIPI-119). `Profiles` would compose them anywhere, so this table alone
 * keeps them on `main`. `browser_ask_owner`
 * (PR 3c) always asks: it hands the browser to the owner and waits for Done. `browser_sign_in` (PR 3d) signs in with a
 * Vault login, asking as the Vault decides (always, after MiPi read a page).
 */
const BROWSER = [
  "browser_open",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_screenshot",
  "browser_ask_owner",
  "browser_sign_in",
] as const;

/**
 * Adding plugs, signing in to them, fixing and removing them from chat (MIPI-142, MIPI-144): MiPi and purpose bots only,
 * never a cobot or a side chat. Each asks the owner first, except `plug_directory`, which only reads MiPi's own list.
 */
const PLUG_MANAGE_TOOLS = [
  "plug_directory",
  "plug_add",
  "plug_connect",
  "plug_update",
  "plug_remove",
] as const;

/**
 * The owner's computers (MIPI-153): an opt-in tool group, off for every bot (MiPi included) until the owner turns it on
 * in Settings → Computers; a cobot uses its bot's. A cobot is refused the last three when it calls them.
 * `edit`, `write`, `bash` and `powershell` ask for the owner's time-limited yes.
 */
const COMPUTERS_GROUP = {
  computers: [
    "computer_list",
    "computer_files",
    "computer_use",
    "read",
    "edit",
    "write",
    "bash",
    "powershell",
    "computer_folders",
    "computer_setup",
    "computer_add_folder",
  ],
} as const;

export const PROFILE_TABLE: ProfileTable = {
  default: {
    label: "Everyday",
    description:
      "Everyday tools: scheduling, history search, memory, web pages and web search, with vault access for bots",
    tools: EVERYDAY,
    // Only a conversation that acts for a bot (MiPi, a purpose bot, a cobot) uses a bot's vault grants (MIPI-136): a
    // side chat is never offered these.
    botScopedTools: [...VAULT, ...PLUG_TOOLS],
    // A purpose bot on default makes and manages its own cobots (COD-233, MIPI-136); its cobots and side chats don't.
    botTools: [
      "create_cobot",
      "message_cobot",
      "stop_cobot_run",
      "list_cobots",
      "archive_cobot",
      ...PLUG_MANAGE_TOOLS,
    ],
    toolGroups: COMPUTERS_GROUP,
  },
  empty: {
    label: "Just chat",
    description: "Plain chat, no tools",
    tools: [],
  },
  pidu: {
    // The relay's chats from before bots (now archived) read this profile; the relay reaches MiPi since COD-197. Not
    // offered by the pickers.
    description: "The PiDu relay before bots: the default tools",
    tools: EVERYDAY,
  },
  main: {
    description: "MiPi, the main bot: everyday tools, bot management and its own cobots",
    // MiPi alone runs on main, so its vault tools stay in `tools`, where they always were: the prefix stays cached.
    tools: [
      ...EVERYDAY,
      ...VAULT,
      ...PLUG_TOOLS,
      ...PLUG_MANAGE_TOOLS,
      ...BROWSER,
      "create_bot",
      "bind_door",
      "message_bot",
      "list_bots",
      "stop_bot_run",
      "create_cobot",
      "message_cobot",
      "stop_cobot_run",
      // After the tools that stop work, so "stop" reads as those (MIPI-183).
      "archive_bot",
    ],
    toolGroups: COMPUTERS_GROUP,
  },
};
