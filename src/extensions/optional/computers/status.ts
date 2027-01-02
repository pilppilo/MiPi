/**
 * What Computers says of itself to a bot that asks (MIPI-237, core's `featureStatus`): unavailable on this
 * installation, or which of its two switches is off. It contacts no PC, and says nothing of one.
 */
import { connectorsOf } from "../../../agent/connectors.ts";
import type {
  Asker,
  FeatureStatus,
  FeatureStatusApi,
  FeatureStatusSource,
} from "../../../agent/feature-status.ts";
import { ComputersRuntime } from "./relay.ts";
import { COMPUTERS_OWNER } from "./settings-routes.ts";
import { relayKeyProblem } from "./tokens.ts";

/** The tool group the bots' switches turn on (`src/extensions/profiles.ts`). */
export const COMPUTERS_GROUP = "computers";

/** How Computers stands on this installation, whoever asks. */
export type ComputersInstallation =
  | { readonly kind: "not-running" }
  /** No usable `MIPI_VAULT_KEY`: the relay has no key to sign with. */
  | { readonly kind: "no-key" }
  | { readonly kind: "ready"; readonly enabled: boolean };

/** Both checks: a runtime can be open on an installation without a key. */
export async function computersInstallation(
  api: Pick<FeatureStatusApi, "registry">,
): Promise<ComputersInstallation> {
  const runtime = connectorsOf(api.registry).gateway(COMPUTERS_OWNER);
  if (!(runtime instanceof ComputersRuntime)) return { kind: "not-running" };
  if (relayKeyProblem(await runtime.key()) !== undefined) return { kind: "no-key" };
  return { kind: "ready", enabled: runtime.enabled() };
}

const PLACE = "Settings → Computers";
const NO_SWITCH = "No switch in Settings changes that.";
const PC_UNKNOWN = "Whether a PC is paired or online isn't known from here.";
const COBOT_LIMITS =
  "A cobot follows its bot's switch, and even with it on can't help pair a PC or add a folder.";

/** What the owner is told, from the installation and who asks. */
export function computersStatus(
  asker: Asker,
  installation: ComputersInstallation,
): Omit<FeatureStatus, "label"> {
  if (asker.kind === "chat") {
    return {
      state: "not for this chat",
      detail:
        "Only MiPi, purpose bots and their cobots can use the owner's computers: the owner asks one of them.",
    };
  }
  switch (installation.kind) {
    case "not-running":
      return {
        state: "unavailable",
        detail: `Computers isn't running on this MiPi right now. ${NO_SWITCH}`,
      };
    case "no-key":
      return {
        state: "unavailable",
        detail: `This MiPi was deployed without a working MIPI_VAULT_KEY, which Computers needs. ${NO_SWITCH}`,
      };
    case "ready":
      break;
    default: {
      const _: never = installation;
      throw new Error("Unknown computers installation");
    }
  }
  const limits = asker.kind === "cobot" ? ` ${COBOT_LIMITS}` : "";
  const bot = asker.kind === "cobot" ? asker.bot : asker;
  if (bot === undefined) {
    return {
      state: "unavailable",
      detail: "This cobot's bot is archived or gone, so there is no switch to turn on for it.",
    };
  }
  const main = installation.enabled;
  const own = asker.toolGroups.includes(COMPUTERS_GROUP);
  const ownSwitch = `the switch for ${bot.name} under "Bots that may use them"`;
  if (main && own) {
    return {
      state: "on",
      detail: `It works only when the owner asks for it in a message, never from a reminder. ${PC_UNKNOWN}${limits}`,
    };
  }
  const off =
    !main && !own
      ? `Two switches are off in ${PLACE}: the main Computers switch, and ${ownSwitch}. The owner has to turn on both.`
      : main
        ? `One switch is off in ${PLACE}: ${ownSwitch}. The main Computers switch is on.`
        : `One switch is off in ${PLACE}: the main Computers switch. The switch for ${bot.name} is on.`;
  return { state: "off", detail: `${off} ${PC_UNKNOWN}${limits}` };
}

export const computersFeatureStatus: FeatureStatusSource = {
  label: "Computers",
  read: async (asker, api) => computersStatus(asker, await computersInstallation(api)),
};
