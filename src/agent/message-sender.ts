/** Who sent a message, saved with it for the chat and search to show (MIPI-253). The model never reads it. */
import type { SavedOrigin } from "../lib/message-origin.ts";
import { UserEntry } from "./pi/durable.ts";

/**
 * The `entry` of an input that isn't the owner's. It stays a `pi.user` entry, so everything that reads user messages
 * still does; `src/lib/message-origin.ts` reads the data back.
 */
// pi-ledger L29: MiPi's own data on Pi Durable's user entry, under `mipi`.
export const sentBy = (origin: SavedOrigin) => ({
  kind: UserEntry.kind,
  data: {
    mipi: {
      type: origin.type,
      ...(origin.style === undefined ? {} : { style: origin.style }),
      parts: origin.parts.map(({ from, text }) => ({
        from: {
          name: from.name,
          ...(from.conversationId === undefined ? {} : { conversationId: from.conversationId }),
        },
        ...(text === undefined ? {} : { text }),
      })),
    },
  },
});
