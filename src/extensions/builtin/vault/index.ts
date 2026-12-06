import { defineExtension } from "../../../agent/pi/durable.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import {
  secretGetTool,
  secretRequestTool,
  vaultListTool,
  vaultRequestLoginTool,
  vaultRequestSecretTool,
} from "./tools.ts";

export const vaultExtension: MipiExtension = {
  name: "vault",
  tier: "builtin",
  replaceable: true,
  pi: defineExtension({
    name: "vault",
    tools: [
      vaultListTool,
      secretGetTool,
      secretRequestTool,
      vaultRequestSecretTool,
      vaultRequestLoginTool,
    ],
  }),
  untrustedTools: [secretGetTool.name, secretRequestTool.name],
};
