---
"mipi": patch
---

MIPI-230: a tidier menu, and no white behind the keyboard.

**Changed**

- In the menu, the logo, avatars, icons and headings all start on one line and every name on another, on a phone and on a wide screen. Rows on a phone are closer together, side chats have an icon, and cobots branch from their bot.
- The logo is laid out like a bot's row, level with the buttons beside it, and the face in a wide screen's chat header is the size of the ones in the menu.

**Fixed**

- Labels and text in the panel under a bot's name line up and share one style, on a wide screen.
- A name in the menu no longer turns violet under the pointer.
- The installed app on Android no longer shows white behind a moving keyboard or under the app in the dark. Android takes those colors from the app's manifest, which has room for one theme only, so in the light theme they are dark too, and so is the launch screen.

**Pi Durable**

- None. No ledger changes.

**Migration**

- An installed app on Android picks up the new colors within a day or so, after it has been closed. Removing MiPi and installing it again does it at once; then sign in and turn notifications on again.
