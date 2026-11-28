import { defineExtension } from "../../../agent/pi/durable.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import { secretGetTool, secretRequestTool, vaultListTool } from "./tools.ts";

export const vaultExtension: MipiExtension = {
  name: "vault",
  tier: "builtin",
  replaceable: true,
  pi: defineExtension({ name: "vault", tools: [vaultListTool, secretGetTool, secretRequestTool] }),
  untrustedTools: [secretGetTool.name, secretRequestTool.name],
};
