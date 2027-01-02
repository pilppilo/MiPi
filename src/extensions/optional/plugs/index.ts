/**
 * Plugs (MIPI-139): the owner connects remote MCP servers, and bots call their tools. Optional: one line in
 * `optional.ts`. Its tools reach a conversation only through the profiles (`plug_list`, `plug_schema`, `plug_call`,
 * bot-scoped; `plug_add` and `plug_connect` for MiPi and purpose bots, MIPI-142), its settings live under `/api/plugs`
 * (MIPI-140), and the web door shows Settings → Plugs while the `plugs` capability is advertised. MIPI-144 adds the
 * built-in directory (`plug_directory`, and Settings' quick add) and `plug_update` and `plug_remove`.
 *
 * Every plug tool that reaches a server is untrusted: the server writes its tools' descriptions and schemas as well as
 * their results, and `plug_add`, `plug_connect` and `plug_update` read what a server says too (its tool list, its
 * sign-in address). `plug_directory` reads only MiPi's own static list, and `plug_remove` reaches no server: neither
 * taints the turn.
 */
import { defineExtension } from "../../../agent/pi/durable.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import { plugDirectoryTool } from "./directory.ts";
import {
  PLUG_ADD_TOOL,
  PLUG_CONNECT_TOOL,
  PLUG_UPDATE_TOOL,
  plugAddTool,
  plugConnectTool,
  plugRemoveTool,
  plugUpdateTool,
} from "./manage.ts";
import { plugsRoutes } from "./routes.ts";
import { plugsFeatureStatus } from "./status.ts";
import { plugsSection } from "./section.ts";
import {
  PLUG_CALL_TOOL,
  PLUG_LIST_TOOL,
  PLUG_SCHEMA_TOOL,
  plugCallTool,
  plugListTool,
  plugSchemaTool,
} from "./tools.ts";
import { PLUG_ORIGIN_PREFIX } from "./wake.ts";

export const PLUGS_CAPABILITY = "plugs";

export const plugsExtension: MipiExtension = {
  name: "plugs",
  tier: "optional",
  pi: defineExtension({
    name: "plugs",
    tools: [
      plugListTool,
      plugSchemaTool,
      plugCallTool,
      plugDirectoryTool,
      plugAddTool,
      plugConnectTool,
      plugUpdateTool,
      plugRemoveTool,
    ],
    // Static text, after core's preamble: the same words in every request, so the prompt prefix stays cached.
    sections: [plugsSection],
  }),
  untrustedTools: [
    PLUG_LIST_TOOL,
    PLUG_SCHEMA_TOOL,
    PLUG_CALL_TOOL,
    PLUG_ADD_TOOL,
    PLUG_CONNECT_TOOL,
    PLUG_UPDATE_TOOL,
  ],
  // A service can repeat what the bot told it, so only what the bot didn't write first counts (MIPI-202).
  addressTools: { [PLUG_CALL_TOOL]: "answered" },
  featureStatus: plugsFeatureStatus,
  capabilities: [PLUGS_CAPABILITY],
  routes: [plugsRoutes],
  // A sign-in's return waking the chat that started it (`wake.ts`): automated, never the owner's own words, but the
  // owner started that sign-in (`owner-automated`, MIPI-154).
  origins: [
    { prefix: PLUG_ORIGIN_PREFIX, source: "plug", automated: true, authority: "owner-automated" },
  ],
};
