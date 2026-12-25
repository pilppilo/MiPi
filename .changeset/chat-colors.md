---
"mipi": minor
---

MIPI-226: a chat takes its bot's color, and MiPi's jade replaces the violet everywhere else.

**Added**

- **Chat colors.** Your messages, Send, Stop, links and the main button of a card or sheet take the color of the bot you are talking to. A cobot's chat has its bot's color, and a side chat has MiPi's. Text stays readable in every color, light and dark.
- **Chat color**, a choice for each purpose bot: match the bot, or use MiPi's color. The bot's face keeps its own color either way. It is under **Bot settings → Appearance** on a phone, or in the **Look** tab on a wide screen, and Reset to default clears it. On a phone a small chat under it shows the color as you pick. It needs an agent with `bot.avatars`.

**Changed**

- **No more violet.** The menu, Settings, the Workbench and sign-in have MiPi's color: jade, or the one you gave MiPi.
- **Your messages** are in color in place of gray, in the dark too.

**Pi Durable**

- None.

**Migration**

- None. The choice is a new optional field on a bot's saved look. An older build ignores it.
