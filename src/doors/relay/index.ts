/**
 * The PiDu relay's registration with core (COD-210): its request-id prefix. The relay's answer is read back by the
 * client (`RelayRuntime.result`), never pushed, so it registers no delivery adapter and no pending inputs.
 */
import type { DoorRegistration } from "../../agent/connectors.ts";
import { BACKGROUND_CONTEXT } from "../../agent/pi/context.ts";
import { RelayDoc } from "./relay.ts";
import { RELAY_BINDING } from "./requests.ts";

export const relayDoor: DoorRegistration = {
  name: "relay",
  origins: [
    {
      prefix: "relay",
      source: "relay",
      automated: false,
      authority: "external",
      // pi-ledger L8: match the envelope used by the relay before entries carry a submission id.
      matchesTranscript: (text) => /^\[PiDu(?: · [^\n]+)?\]\n<relay from="pidu">\n/.test(text),
    },
  ],
  awaited: async (api, inputs) =>
    (await api.snapshot(RelayDoc, BACKGROUND_CONTEXT))?.receipts.some(
      ({ conversationId, submissionId }) =>
        conversationId === api.conversationId && inputs.has(submissionId),
    ) === true,
  rebindableKeys: [RELAY_BINDING],
};
