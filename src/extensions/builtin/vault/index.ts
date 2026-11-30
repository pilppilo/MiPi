import { defineExtension } from "../../../agent/pi/durable.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import {
  secretGetTool,
  secretRequestTool,
  vaultListTool,
  vaultRequestSecretTool,
} from "./tools.ts";

export const vaultExtension: MipiExtension = {
  name: "vault",
  tier: "builtin",
  replaceable: true,
  pi: defineExtension({
    name: "vault",
    tools: [vaultListTool, secretGetTool, secretRequestTool, vaultRequestSecretTool],
  }),
  untrustedTools: [secretGetTool.name, secretRequestTool.name],
};
