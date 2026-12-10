/**
 * Plugs (MIPI-139): the owner connects remote MCP servers, and bots call their tools. Optional: one line in
 * `optional.ts`. Its tools reach a conversation only through the profiles (`plug_list`, `plug_schema`, `plug_call`,
 * bot-scoped), its settings live under `/api/plugs` (MIPI-140), and the web door shows Settings → Plugs while the
 * `plugs` capability is advertised.
 *
 * Every plug tool is untrusted: the server writes its tools' descriptions and schemas as well as their results.
 */
import { defineExtension } from "../../../agent/pi/durable.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import { plugsRoutes } from "./routes.ts";
import {
  PLUG_CALL_TOOL,
  PLUG_LIST_TOOL,
  PLUG_SCHEMA_TOOL,
  plugCallTool,
  plugListTool,
  plugSchemaTool,
} from "./tools.ts";

export const PLUGS_CAPABILITY = "plugs";

export const plugsExtension: MipiExtension = {
  name: "plugs",
  tier: "optional",
  pi: defineExtension({ name: "plugs", tools: [plugListTool, plugSchemaTool, plugCallTool] }),
  untrustedTools: [PLUG_LIST_TOOL, PLUG_SCHEMA_TOOL, PLUG_CALL_TOOL],
  capabilities: [PLUGS_CAPABILITY],
  routes: [plugsRoutes],
};
