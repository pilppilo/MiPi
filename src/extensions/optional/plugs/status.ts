/**
 * What Plugs says of itself to a bot that asks (MIPI-237, core's `featureStatus`). MiPi hears which plugs only other
 * bots have, since it manages them. Any other bot gets the same words whether there are such plugs or not, so that
 * nothing hints at one (decided by the owner).
 */
import { liveBots } from "../../../agent/bots.ts";
import type { FeatureStatusSource } from "../../../agent/feature-status.ts";
import type { Tx } from "../../../agent/pi/durable.ts";
import { type PlugConfig, PlugsDoc } from "./state.ts";

const PLACE = "Settings → Plugs";

/** A name on one line, with nothing in it that hides or reorders text. */
const shown = (name: string): string => `"${name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"]/gu, "")}"`;

/** The plugs MiPi itself wasn't given, each with the live bots that have it. */
async function othersPlugs(tx: Tx, main: number): Promise<readonly string[]> {
  const names = new Map((await liveBots(tx)).map(({ id, name }) => [id as number, name]));
  const plugs: readonly PlugConfig[] = (await tx.doc(PlugsDoc)).plugs;
  return plugs
    .filter(({ bots }) => !bots.includes(main))
    .map(({ name, bots }) => {
      const having = bots.flatMap((id) => names.get(id) ?? []);
      return `${shown(name)} (${having.length === 0 ? "no active bot has it" : `only ${having.join(", ")}`})`;
    });
}

export const plugsFeatureStatus: FeatureStatusSource = {
  label: "Plugs",
  read: async (asker, api, context) => {
    switch (asker.kind) {
      case "main": {
        const others = await api.commit((tx) => othersPlugs(tx, asker.id), context);
        return others.length === 0
          ? {
              state: "on",
              detail: `plug_list shows the services you may use. The owner connects more in ${PLACE}.`,
            }
          : {
              state: "on",
              detail: `plug_list shows the services you may use. Connected, but not given to you: ${others.join("; ")}. The owner chooses which bots have a plug in ${PLACE}.`,
            };
      }
      case "bot":
        return {
          state: "on",
          detail: `plug_list shows the services you may use. The owner connects services and chooses which bots have them in ${PLACE}.`,
        };
      case "cobot":
        return {
          state: "on",
          detail: `plug_list shows the services you may use, which are your bot's. A cobot can't add or change one. The owner does that in ${PLACE}.`,
        };
      case "chat":
        return {
          state: "not for this chat",
          detail:
            "Only MiPi, purpose bots and their cobots can use connected services: the owner asks one of them.",
        };
      default: {
        const _: never = asker;
        return undefined;
      }
    }
  },
};
