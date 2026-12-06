/**
 * Which tools each profile offers (the mechanism is `src/agent/profiles.ts`). Every tool is opt-in: a new tool reaches
 * a conversation only once it is named here, in the same PR as the change to `test/profiles.test.ts`. A name no
 * installed extension registers offers nothing.
 */
import type { ProfileTable } from "../agent/profiles.ts";

const EVERYDAY = ["schedule", "search_history", "remember", "forget", "web_fetch"] as const;

const VAULT = [
  "vault_list",
  "secret_get",
  "secret_request",
  "vault_request_secret",
  "vault_request_login",
] as const;

export const PROFILE_TABLE: ProfileTable = {
  default: {
    label: "Everyday",
    description: "Everyday tools: scheduling, history search, memory, web pages and vault access",
    tools: [...EVERYDAY, ...VAULT],
    // A purpose bot on default manages its own cobots (COD-233); its cobots and plain chats don't get these.
    botTools: ["list_cobots", "archive_cobot"],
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
    description: "MiPi, the main bot: everyday tools and bot management",
    tools: [
      ...EVERYDAY,
      ...VAULT,
      "create_bot",
      "bind_door",
      "message_bot",
      "list_bots",
      "stop_bot",
    ],
  },
};
