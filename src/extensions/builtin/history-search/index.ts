/**
 * The `history-search` built-in: `search_history`, which hands a question about earlier conversations to a subagent.
 * The subagent's own tool (`search_conversations`) is a helper extension: installed, never in the default selection,
 * selected only by the subagent the tool creates. Which conversations it searches is core's conversation visibility.
 */
import { defineExtension } from "../../../agent/pi/durable.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import { conversationSearchExtension, searchHistoryTool } from "./search.ts";

export const historySearchExtension: MipiExtension = {
  name: "history-search",
  tier: "builtin",
  replaceable: true,
  pi: defineExtension({ name: "history-search", tools: [searchHistoryTool] }),
  helpers: [conversationSearchExtension],
  // Its answer is written from other conversations' turns, which may hold a page, a secret's response, or a relay or
  // bot message: it carries that text into this chat, so it counts as untrusted like the tools that read it
  // (MIPI-120 review).
  untrustedTools: [searchHistoryTool.name],
};
