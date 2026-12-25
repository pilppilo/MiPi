---
"mipi": minor
---

MIPI-224: reminders, memory and bot work are judged by what the current turn read, not by everything the chat ever read.

**Changed**

- On your own turns and reminders, setting a reminder, saving or forgetting a memory, and giving work to a bot or cobot show a card only if the same turn read outside content (a web page, a search, a plug's answer). Before, one page or private answer made every later one ask until a reset.
- Making a bot, connecting a door and archiving a bot are refused only in a turn that read outside content. The refusal says that asking again in a new message works.
- Private data in the chat is no longer a reason to ask for these on your own turns. The card's logged reason is `outside-content`.
- Turns from the relay or another bot keep the whole-chat rule.
- A page read in an earlier turn can still steer the bot, so it could now set a reminder, save a lesson or message a bot without a card. The rules for web addresses, plug changes, the Vault and computers are unchanged.

**Fixed**

- A turn with no input, or one of unknown origin, no longer counts as the owner's for these tools.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Not one-way.
