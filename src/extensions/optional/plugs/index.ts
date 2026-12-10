/**
 * Plugs (MIPI-139): the owner connects remote MCP servers, and bots call their tools. Optional: one line in
 * `optional.ts`. Its tools reach a conversation only through the profiles (`plug_list`, `plug_schema`, `plug_call`,
 * bot-scoped; `plug_add` and `plug_connect` for MiPi and purpose bots, MIPI-142), its settings live under `/api/plugs`
 * (MIPI-140), and the web door shows Settings → Plugs while the `plugs` capability is advertised.
 *
 * Every plug tool is untrusted: the server writes its tools' descriptions and schemas as well as their results, and
 * `plug_add` and `plug_connect` read what a server says too (its tool list, its sign-in address).
 */
import { defineExtension } from "../../../agent/pi/durable.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import { PLUG_ADD_TOOL, PLUG_CONNECT_TOOL, plugAddTool, plugConnectTool } from "./manage.ts";
import { plugsRoutes } from "./routes.ts";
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
    tools: [plugListTool, plugSchemaTool, plugCallTool, plugAddTool, plugConnectTool],
    // Static text, after core's preamble: the same words in every request, so the prompt prefix stays cached.
    sections: [plugsSection],
  }),
  untrustedTools: [
    PLUG_LIST_TOOL,
    PLUG_SCHEMA_TOOL,
    PLUG_CALL_TOOL,
    PLUG_ADD_TOOL,
    PLUG_CONNECT_TOOL,
  ],
  capabilities: [PLUGS_CAPABILITY],
  routes: [plugsRoutes],
  // A sign-in's return waking the chat that started it (`wake.ts`): automated, never the owner's own words.
  origins: [{ prefix: PLUG_ORIGIN_PREFIX, source: "plug", automated: true }],
};
