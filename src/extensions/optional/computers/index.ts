/**
 * The owner's own computers (MIPI-153): a Linux or Windows PC the owner paired runs Pi Durable's `pi-env agent`,
 * which dials out to MiPi; MiPi never connects in. Optional: one line in `optional.ts`, and off on a lane without
 * `MIPI_PC_TOKEN_KEY`.
 *
 * Milestone 2 is the relay alone: pairing, tokens, the host socket and one session for a headless check (`admin.ts`).
 * It adds no tools: reading (Milestone 3) and writing and running commands under the owner's time-bounded grant
 * (Milestone 4) come later, on profiles that opt in, never `default` (AGENTS.md, "No default tools").
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import { relayEdge } from "./edge.ts";
import { ComputersRuntime, HOST_PING, HOST_PONG } from "./relay.ts";
import { PRIVATE_TABLES } from "./store.ts";

export const computersExtension: MipiExtension = {
  name: "computers",
  tier: "optional",
  gateways: [
    {
      prefix: "/v1",
      privateTables: PRIVATE_TABLES,
      autoResponse: { request: HOST_PING, response: HOST_PONG },
      edge: relayEdge,
      open: (context) => new ComputersRuntime(context),
    },
  ],
};
