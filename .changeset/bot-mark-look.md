---
"mipi": minor
---

MIPI-39: choose a bot's look in the web door. The bot panel has a **Look** tab beside **Details**, where the owner picks the shape, letters and colour of a bot's mark. Every device shows the same look.

**Added**

- **Look tab.** The bot panel (tap the mark at the top) opens on **Details**, as before, with a **Look** tab next to it for MiPi and purpose bots. Cobots, archived bots and chats from before bots have no Look tab. The tab shows the mark large, plus the sidebar mark working, waiting and asleep. Its controls:
  - **Shape:** squircle, circle, rounded square or hexagon.
  - **Letters:** the first letter (MiPi's logo for MiPi), the name's initials, a few emoji, none, or the owner's own (up to two letters, or one emoji).
  - **Colour:** a hue slider and ten quick colours. Saturation, lightness and the ink follow from the hue, so a mark reads in light and dark.
  - **Shuffle** and **Reset.** Reset puts the default back, MiPi's logo included.
- **Saving.** A shape, chip, colour, Shuffle or Reset saves at once. The slider saves when it's let go (or a touch drag is cancelled), and typed letters on Enter or on leaving the field, so dragging or typing sends one command, not one per step. The editor compares against what it has already sent, not the last echo: a Reset right after a hue change still resets, a look is never sent twice, and the echo of an earlier save never snaps a drag back.
- **Protocol.** `bot.mark` sets a bot's look, or clears it with `null`. `bot.marks` sends every look on connect and to every open tab on each change. Both sit behind the new `bot.marks` capability, so an older agent shows no Look tab. The agent refuses a look for a cobot, a subagent, a chat from before bots, an unknown conversation or an archived bot. It also refuses text that is empty, invisible, control characters (inside an emoji too), more than two letters, or emoji mixed with letters. Keycaps and subdivision flags count as one emoji. Resetting a bot with no look writes nothing and tells no tab. The initials chip only offers letters the agent accepts. `botMarkText` and `parseBotLook` in `src/protocol.ts` judge text the same way for the editor and the agent, and validate looks on the wire and when read back.

**Changed**

- **Marks are drawn as a face inside the mark.** The face is a gradient cut to its shape by a mask. The working glow and the waiting ring are drop shadows on the outer box, so they follow any shape, the hexagon included. The default squircle is now a true squircle rather than a rounded square.
- **MiPi's logo** draws its strokes in the mark's ink, so it reads on a light hue too. On a hue the owner picks, its dot takes a tint of that hue. The logo next to the wordmark and the app icon don't change.
- **Lint.** Only the web door may import its document (`src/doors/web/state.ts`). The rule mirrors the Telegram door's.

**Pi Durable**

- No version change and no ledger change. The web door's new session document is a plain `defineDoc`, like the Telegram and relay doors' documents.

**Migration**

- None. Looks live in a new session document, `app.web-marks`, one entry per bot that has a look. A bot without one keeps today's look. An older build ignores the document, and archiving a bot keeps its entry.
