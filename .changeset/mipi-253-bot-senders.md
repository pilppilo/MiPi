---
"mipi": minor
---

MIPI-253, first part (covers MIPI-242): a message from another bot shows as that bot's, not as yours.

**Changed**

- **A message from another bot, or from PiDu, is on the left**, in a bubble with the sender's name above it and in the sender's color. It has formatted text and no tags. Before, it stood on the right as "You", with raw tags and Markdown.
- **The name is the bot's name now**, also after a rename. Click it to open that bot's chat.
- **A long message shows its first lines** with a **Show more** button. On a computer each one has a Copy button; on a phone, press and hold as before.
- **A plug's sign-in is one muted line** in MiPi's words, without the instructions meant for the bot.
- **Messages that wait in the queue look the same.**
- **Search says who sent a message**, and matches what you read in the chat, not the tags around it.
- **Show system entries** shows such a message as it was stored, with its sender, time and type.

**Fixed**

- Your own waiting message no longer goes away early when a bot sends the same words.
- Opening a message from search no longer moves the whole page in a long chat.
- A waiting message no longer touches the text above it.

**Pi Durable**

- Ledger: L29 added (MiPi's own data on a `pi.user` entry), L8 updated.

**Migration**

- Nothing to do. New messages carry optional data about their sender, which an older build ignores. Not one-way.
- Older messages get the new look from their stamp, with the name they had then, no color and no link. Those from before stamps stay as they were.
- What the bots read, and their own history search, don't change.
