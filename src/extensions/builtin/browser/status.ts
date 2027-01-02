/**
 * What the browser says of itself to a bot that asks (MIPI-237, core's `featureStatus`). It reads the settings and the
 * stored meter (`BrowserLane.look`), never `ready`, which bills usage and can stop a browser.
 */
import { browserSettingsOf, BrowserSettingsDoc } from "../../../agent/browser-settings.ts";
import { connectorsOf } from "../../../agent/connectors.ts";
import type { FeatureStatusSource } from "../../../agent/feature-status.ts";

export const browserFeatureStatus: FeatureStatusSource = {
  label: "Browser",
  read: async (asker, api, context) => {
    if (asker.kind !== "main") {
      return {
        state: "not for this chat",
        detail: "Only MiPi itself can use the browser: the owner asks MiPi for it.",
      };
    }
    const settings = await api.commit(
      async (tx) => browserSettingsOf(await tx.doc(BrowserSettingsDoc)),
      context,
    );
    const look = connectorsOf(api.registry).browsers.look(settings, api.now());
    switch (look.kind) {
      case "ready":
        return {
          state: "on",
          detail: "It works only when the owner asks for it in a message, never from a reminder.",
        };
      case "off":
        return {
          state: "off",
          detail: `${look.reason} Opening a page with it also asks the owner to turn it on.`,
        };
      case "unavailable":
        return { state: "unavailable", detail: look.reason };
      default: {
        const _: never = look;
        return undefined;
      }
    }
  },
};
