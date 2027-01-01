---
"mipi": minor
---

MIPI-225: bots have faces. MiPi and every purpose bot shows a face in its own shape and color, and its eyes say what the bot is doing. The earlier marks stay, as Legacy.

To give a bot you already styled a face: **Bot settings → Appearance → Face** on a phone, or the **Look** tab on a wide screen.

**Added**

- **Faces.** Eight shapes (Dip, Dome, Peak, Slope, Crown, Tabs, Crest, Flat) in eight colors, or any hue on the slider. MiPi starts as the jade Dip, and any bot can have any shape. A bot without a look of its own gets a shape and color from its id, the same on every device and never MiPi's.
- **Moods.** Needs you, thinking, working, listening, done, asleep and idle, from what the bot is really doing. The name and state are still written beside the face for a screen reader. With reduced motion each mood is a still pose, and nothing moves in a hidden tab or out of view.
- **A look for a new bot.** New bot has the shapes and colors under the name, and the look is saved together with the bot (`look` on `bot.create`).
- **`bot.avatars`**, a capability of the web door. With an agent that has `bot.marks` alone, faces still draw, but Appearance and New bot's look are hidden, since that agent would refuse the new shapes.

**Changed**

- **Appearance** starts with Face or Legacy, then that style's shapes. Switching keeps the color, and a Legacy mark's letters or emoji come back with it. The chip with a name's two initials is gone: type them instead.
- **Legacy marks take the faces' softer colors.** Looks saved before this keep their shape, letters and hue, and are drawn as Legacy. MiPi without a saved look changes from the "Mi" mark to the face; the logo and app icon don't change here.
- **Cobots and side chats have no mark** in the chat header or their settings, as in the sidebar. Before, those two places drew one from the name's first letter.
- **American English** is the rule for new text and code (`AGENTS.md`).

**Pi Durable**

- None.

**Migration**

- None. Looks are stored as before, with eight more shape names. An older build shows its default mark for a shape it doesn't know, and the look is still there after an upgrade.
