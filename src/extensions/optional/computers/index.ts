/**
 * The owner's own computers (MIPI-153): a Linux or Windows PC the owner paired runs Pi Durable's `pi-env agent`,
 * which dials out to MiPi; MiPi never connects in. Optional: one line in `optional.ts`. Its relay's tokens are signed
 * with a key derived from the lane's `MIPI_VAULT_KEY`, and it is off on a lane without one.
 *
 * - Milestone 2: the relay (pairing, tokens, the host socket, one session for a headless check, `admin.ts`).
 * - Milestone 3a: Settings → Computers (`/api/computers`, `settings-routes.ts`, the `computers` capability) with the
 *   master switch, off by default on every lane; and the per-bot opt-in, core's tool group `computers`
 *   (`src/extensions/profiles.ts`), off by default for every bot, MiPi included, and inherited by cobots.
 *
 * It adds no tools yet: reading (Milestone 3b) and writing and running commands under the owner's time-bounded grant
 * (Milestone 4) come later, only in the `computers` tool group (AGENTS.md, "No default tools").
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import { relayEdge } from "./edge.ts";
import { ComputersRuntime, HOST_PING, HOST_PONG } from "./relay.ts";
import { COMPUTERS_OWNER, computersRoutes } from "./settings-routes.ts";
import { PRIVATE_TABLES } from "./store.ts";

/** The web door shows Settings → Computers while this is advertised. */
export const COMPUTERS_CAPABILITY = "computers";

export const computersExtension: MipiExtension = {
  name: COMPUTERS_OWNER,
  tier: "optional",
  capabilities: [COMPUTERS_CAPABILITY],
  routes: [computersRoutes],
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
