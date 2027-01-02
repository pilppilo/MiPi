/**
 * The `status` built-in (MIPI-237): `mipi_status`, which tells a bot what is off for it, where the owner turns it on,
 * and which version of MiPi runs. The features say it themselves (core's `featureStatus`); this only asks and words it.
 *
 * Trusted on purpose (not in `untrustedTools`): it returns MiPi's own words and names the owner gave, so looking it up
 * never counts as reading outside content. It lists features, never tools: it is no tool search (AGENTS.md).
 */
import { connectorsOf } from "../../../agent/connectors.ts";
import type { MipiExtension } from "../../../agent/extensions.ts";
import type { FeatureStatus } from "../../../agent/feature-status.ts";
import { defineExtension, section, type ToolRegistration } from "../../../agent/pi/durable.ts";
import { obj } from "../../../agent/pi/schema.ts";
import { MIPI_VERSION } from "../../../version.ts";

export const MIPI_STATUS_TOOL_NAME = "mipi_status";

/**
 * When to look. Static, so the prefix stays cached (pi-ledger L3): what is off is never put in a section. Shown only
 * where the tool is offered. Its wording is measured: run `pnpm eval:status` after a change.
 */
export const STATUS_SECTION_TEXT =
  "Before you say that you don't have something or can't do it, such as using the owner's computer, a browser or a " +
  `service, call ${MIPI_STATUS_TOOL_NAME}: it may only be switched off for you. Call it too when asked which version of ` +
  "MiPi is running. Never answer either from memory, a saved lesson, past chats or an issue, since the setup changes. " +
  "Then tell the owner which switch is off and where in Settings it is, and say so when something is unknown; only " +
  "they can turn it on.";

export const statusSection = section("status", (input) =>
  input.agent.tools.some((tool) => tool.name === MIPI_STATUS_TOOL_NAME)
    ? STATUS_SECTION_TEXT
    : undefined,
);

/** The tool's answer, as the model reads it. */
export const statusText = (features: readonly FeatureStatus[]): string =>
  [
    `MiPi version ${MIPI_VERSION}. The owner sees it in Settings → General, or with /version on Telegram.`,
    "How this MiPi is set up for this chat right now:",
    ...features.map(({ label, state, detail }) => `- ${label}: ${state}. ${detail}`),
    "Only the owner can change these. What isn't listed here, this lookup doesn't know.",
  ].join("\n");

export const mipiStatusTool: ToolRegistration = {
  name: MIPI_STATUS_TOOL_NAME,
  description:
    "Look up which of MiPi's features are off or unavailable for this chat, such as the owner's computers, the browser " +
    "and plugs, and where in Settings the owner turns them on. Also gives the installed version of MiPi. Use it before " +
    "saying you can't do something or don't have it, and when asked for the version. It changes nothing.",
  parameters: obj({}),
  replay: "safe",
  // What the owner set up, which someone else's turn may not learn: core decides who may ask.
  action: () => ({ kind: "settings" }),
  execute: async (_args, api, context) => ({
    output: [
      {
        type: "text",
        text: statusText(await connectorsOf(api.registry).features.read(api, context)),
      },
    ],
  }),
};

export const statusExtension: MipiExtension = {
  name: "status",
  tier: "builtin",
  replaceable: true,
  pi: defineExtension({ name: "status", tools: [mipiStatusTool], sections: [statusSection] }),
};
