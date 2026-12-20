---
"mipi": patch
---

MIPI-168, third part: the phone's movements fixed, and its screens finished to the approved design.

**Changed**

- Phone: the drawer, bot settings, New bot, New side chat, Search, Archive, Settings, menus and held messages now match the approved mockup. Personality, Context and Toolkit are native pages instead of desktop forms.
- Phone: sheets, pages and held messages slide away instead of vanishing, and both pages of bot settings follow the finger on a swipe back.
- Phone: an empty chat shows its bot's mark. A copied message says so and goes by itself.

**Fixed**

- Bot settings preserve refusals after a page or sheet closes, guard duplicate configuration submissions, and recover from rejected requests. Creation forms show only the current request's refusal and allow retries. Message actions accept assistive-technology dismissal, and New menu focus avoids scrolling.

- Phone: picking a chat in the drawer made the screen jump to it in one frame. It slides, as closing the drawer does.
- Opening a chat showed its top and then raced through the whole conversation. It opens on the latest message, on every screen size.
- Phone: holding a message could turn the screen solid grey instead of blurring the chat.
- Touch screens: a button no longer stays lit after a tap.
- Wide screens: "Load earlier messages" lines up with the messages under it.
- Bot and side chat creation wait for the agent's answer before dismissal, and refusals are visible inside the phone forms.
- Phone: held messages and their menus stay within the available screen as it changes, and a fresh tap dismisses them.
- Phone: bot settings keep a refusal visible when its page has been closed and honour reduced motion and keyboard focus.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Not one-way.
