import { defineExtension, section } from "../../../agent/pi/durable.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import {
  secretGetTool,
  secretRequestTool,
  vaultListTool,
  vaultRequestLoginTool,
  vaultRequestSecretTool,
} from "./tools.ts";

/**
 * The vault playbook (MIPI-146). Static, so the prefix stays cached (pi-ledger L3); shown only where `vault_list` is
 * offered: MiPi, purpose bots and cobots, never `empty`, a side chat or `pidu`.
 */
export const VAULT_SECTION_TEXT =
  `Before asking the owner for a key or a login, check what this bot already has with ${vaultListTool.name}. If ` +
  "several logins match one site, ask the owner which account in plain words. Never ask for a password, API key, " +
  `token or cookie in chat: ask through ${vaultRequestSecretTool.name} or ${vaultRequestLoginTool.name}, and tell the ` +
  'owner plainly, such as "I\'ll need you to save that key securely" or "I\'ll need you to sign in to that site".';

export const vaultSection = section("vault", (input) =>
  input.agent.tools.some((tool) => tool.name === vaultListTool.name)
    ? VAULT_SECTION_TEXT
    : undefined,
);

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
    sections: [vaultSection],
  }),
  // MIPI-237: a bot has `vault_list` for the rest.
  featureStatus: {
    label: "Vault",
    read: async (asker) =>
      asker.kind === "chat"
        ? {
            state: "not for this chat",
            detail:
              "Only MiPi, purpose bots and their cobots can use saved logins and keys: the owner asks one of them.",
          }
        : undefined,
  },
  untrustedTools: [secretGetTool.name, secretRequestTool.name],
  addressTools: { [secretGetTool.name]: "answered", [secretRequestTool.name]: "answered" },
};
