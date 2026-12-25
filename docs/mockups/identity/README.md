# Mockup: MiPi's new identity (MIPI-223)

The logo, the bots' avatars and the pastel chat colours the owner approved on 24 Dec 2026, kept here so agents can run and copy them. It is **not shipped code**: nothing in `src/`, the build or the tests reads it. The plan, the open decisions and the acceptance list are in Plane, MIPI-223; where the two differ, Plane wins. Delete this folder once the issue ships.

## See it

Open `docs/mockups/identity/index.html` in a browser. No install or build. The phone screens link to each other: MiPi, Code and **+** in the menu, and the menu button back.

| Screen                                                                           | Shows                                                               |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `phones`                                                                         | Three phones side by side, dark and light. Start here.              |
| `menu`, `chat`, `approval`, `new-bot`, `chat-light`                              | The phone app, redrawn from the running app                         |
| `message-box`                                                                    | The message box in all five states                                  |
| `appearance-legacy`                                                              | The same page with Legacy picked                                    |
| `bot-settings`                                                                   | Bot settings, with what the bot can do in plain words               |
| `app-icon`                                                                       | The installed app's icon, and the backgrounds not chosen            |
| `appearance`                                                                     | Bot settings → Appearance: shape, colour and the chat colour option |
| `model`                                                                          | The model sheet                                                     |
| `approval-browser-help`, `approval-browser-on`, `approval-key`, `approval-login` | The other four approval cards                                       |
| `wide-chat`, `wide-approval`, `wide-bot`                                         | A wide screen: the bar, a card, and what a bot can do               |
| `chat-plans`                                                                     | Later, not part of MIPI-223: the bar with MIPI-174's plans          |
| `moods`                                                                          | Every mood, one button each                                         |
| `family`                                                                         | The eight shapes and colours together                               |
| `logo`                                                                           | The logo on light and dark, the app icon and the flat mark, by size |

`images/` has a still of each, and `images/moods-strip.png` shows the moods side by side. With Claude, the live canvas is <https://claude.ai/artifact/VEHfZn9At1XPBm1USVtVwc>, private to the owner's account; use its pages **Phone mockup**, **Family** and **Round 8**. The earlier rounds there were turned down, so don't copy from them.

## What is here

| File                                     | What it is                                                                                                        | In the app                                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `assets/avatars.webp`                    | The bodies without eyes: 8 shapes down, 8 colours across, 400px each, transparent                                 | Copy                                                                                         |
| `assets/tokens.json`                     | The colours, by name, in the sheet's column order; the shapes in its row order                                    | Copy the values                                                                              |
| `assets/icons/`                          | App icons: the dip on mint. Plain, maskable (Android), Apple touch, and a white badge for Android's notifications | Add to `public/icons/` under these new names, and name them in the manifest and `index.html` |
| `assets/favicon.svg`                     | The flat mark with larger eyes, for a browser tab                                                                 | Replace `public/icons/mipi.svg`                                                              |
| `assets/mark.svg`, `assets/wordmark.svg` | The flat mark, and "MiPi" as outlines (Onest 650, SIL Open Font License)                                          | Copy                                                                                         |
| `assets/outlines.json`                   | Each shape as one SVG path, for a flat fallback                                                                   | If needed                                                                                    |
| `face.js`                                | How an avatar moves: moods, springs, blinks                                                                       | Port to `src/client/`                                                                        |
| `render/render.py`                       | Draws `avatars.webp` and the outlines again, the same to the pixel                                                | Leave out                                                                                    |
| `mockup.js`, `mockup.css`, `screens/`    | The mockup's own plumbing, with sample chats and bots                                                             | Never port                                                                                   |

## The avatar

**One rule:** every bot has the same body, satin finish and eyes. Only the top edge and the colour change.

- **Shapes**, in row order: Dip (MiPi's to start with), Dome, Peak, Slope, Crown, Tabs, Crest, Flat.
- **Eyes** are one thing: the round dot of the "i" in MiPi, cut by a flat lid. Two circles of radius 13, centred at x 49 and 111, in the view box `-35 -42 230 230`. Their height for each shape is `EYE_Y` in `face.js`. They are drawn over the picture as two SVG paths, in the colour's `ink`.
- **No** mouths, arms, brows, accessories, white eyes or bar-shaped eyes. The owner turned each of these down: too childish, or too close to Grok Bot and OpenAI's dots.

| Mood      | Lid (from the top) | From below | Moves                                       |
| --------- | ------------------ | ---------- | ------------------------------------------- |
| Idle      | 25%                | 0          | Breathes, blinks, glances around            |
| Listening | 2%                 | 0          | Leans 2°, eyes pulse slightly               |
| Thinking  | 10% to 40%         | 0          | Looks up; one eye opens as the other closes |
| Working   | 42%                | 0          | Reads along a line in four steps            |
| Needs you | 0 (full circle)    | 0          | Eyes 10% larger, a small slow bob           |
| Done      | 0                  | 52%        | A dome, like a smile; one small hop         |
| Asleep    | 87%                | 0          | Settles 3.5%, slow breath                   |

Keep the motion small. No bounce, spin or confetti: the owner turned those down too. With reduced motion, each mood is a still pose.

### Face or Legacy

Appearance offers two styles, side by side: **Face**, the avatars here, and **Legacy**, the app's earlier marks. The owner wants both kept.

- **Any bot can have any shape** in either style, the Dip included.
- **Legacy** keeps its four shapes and its letters: the first letter (the "Mi" for MiPi), none, or two letters or an emoji of the owner's own.
- **Both take the same colours,** quick picks and slider. A legacy mark is a gradient from the colour's `action` towards its `bubble`, with the letters in `ink`, in place of today's bright gradient.
- **Legacy marks have no moods.** They keep today's glow while the bot works. The menu's dots and "Needs you" say the rest.
- New bot offers faces only. Legacy is in Appearance (`appearance-legacy`).

## The colours

A chat takes its bot's colour, in place of the violet accent.

**The owner can turn that off for a bot,** in Bot settings → Appearance → Chat colour: "Match Research" (the default) or "MiPi's colour". The avatar keeps its own colour either way. MiPi's colour means whatever MiPi has now, not always jade. MiPi's own page has no such option. A cobot's chat follows its bot's choice, and a side chat uses MiPi's colour. The menu and anything else outside a chat use MiPi's colour.

| Token         | Used for                                                       |
| ------------- | -------------------------------------------------------------- |
| `bubble`      | The owner's messages, in light and dark                        |
| `action`      | Send, Stop, and the main button of a card or sheet             |
| `ink`         | Text and icons on `bubble` and `action`, and the avatar's eyes |
| `textOnLight` | Links, focus rings and small coloured text on a light page     |
| `textOnDark`  | The same on a dark page                                        |

`ink` on `bubble` is at least 10.9:1 and on `action` at least 6.1:1. `action` on white is only 1.5 to 2.7:1, so never use it for text, a link or the only edge of a control on a light page: that is what `textOnLight` (at least 4.9:1) is for.

### Any colour

The picker keeps the app's slider: the eight colours are quick picks, and the slider gives any hue from 0 to 359. `appearance` has the code.

- **Six of the colours are anchors** around the wheel: clay 17, straw 46, jade 159, sky 201, lilac 247, rose 345. A hue between two of them draws both bodies on top of each other, each turned to that hue with `hue-rotate`, the second faded in by how far along it is. So no colour jumps, and no new images are needed.
- **The tokens** are mixed the same way, by saturation and lightness, at the picked hue. `ink` stays at least 10.8:1 on `bubble` and 5.9:1 on `action` at every hue. `textOnLight` would drop to 3.4:1 around hue 60, so `textOn` in `appearance` darkens it until it reads: at least 4.5:1 on white at every hue, and `textOnDark` the same on a dark page.
- **Sand (36) and slate (211) are greyer than their neighbours,** so they are quick picks only: the slider steps over those two numbers.

## Notes for the build

- Draw with one frame loop for the whole screen, never one per avatar, and only for avatars in view.
- `run` in `face.js` clamps a negative first time step. Keep that: without it "Working" could look up a glance that doesn't exist, and the eyes vanish for good.
- **One avatar in an open chat:** the small one in the header, with a body 32px wide. None beside messages, in the bar of working bots or on an approval card. The owner found more than one bloated.
- **Layout and behaviour are the app's,** redrawn from the app running at `7aa4604`, except for the four pieces the owner asked to have redesigned: the menu's size, the bar of working bots, the model picker and the approval card. Where any other part of a screen differs from the app, the app is right.
- **The message box works as `Composer.tsx` does.** Empty: + and the line, with no Send. Tapped: it opens and the model pill appears. With text: Send. While a reply runs: Stop on the line, and beside Send once there is text. Only Send, Stop and the caret change colour. `chat` lets you try it.
- **Bot settings** says what a bot can do, not its tool names: one closed box with a one-line summary, which opens to groups in plain words. Tapping a group shows its tools' names. The groups come from the tools the bot really has: one with none isn't shown, and a tool in no group goes under "Other tools", so nothing is hidden. The last line names what is off and opens the setting for it.
- **New bot** keeps its name, purpose and tools. New there: the row of shapes and the row of colours.
- **The bar of working bots** is a flat box above the message box, the same width, with the approval card's 14px corners and thin edge: one 52px row per bot. Line one is the bot's name and what it's doing, line two its task. **Open** goes to that bot's chat and the square stops it, as today's two buttons do. They have no background, and a 40 by 44px touch area at least. The ring turns while it works; a still amber dot means it waits for the owner, a grey ring that it's queued.
  - "is reading web pages" comes from the tool it runs, so each tool in `names.ts` needs such a phrase; a tool without one shows "is using" and its label. Then "is thinking", "is waiting its turn", "needs your yes" and "is stopping". Never made-up status text.
- **The model picker** opens as a panel above the message box, not a sheet over the chat. Thinking first, with only the levels the model has, then the models by provider with their context size. The list scrolls. Picking saves at once, as today; tapping outside, typing or the pill closes it. A model that can't read images says so when a picture is attached, as today.
- **The approval card** is flat too: 14px corners, thin lines, 13 to 15px text. The question and the expiry time, where, the first command (tap for details), for how long, the risk, then the note, Deny and Approve. The risk line is the computers extension's own and must stay.
  - **The other four cards** (`images/approval-cards.png`) take the same frame, one row per fact, with the buttons last: `approval-browser-help` is `BrowserTakeoverCard`, `approval-browser-on` is `BrowserEnableCard`, `approval-key` is `MissingSecretCard` and `approval-login` is `LoginRequestCard`. Fields, actions and what is sent stay as today; only the look and shorter words are new.
  - **Every case today's cards word differently keeps its meaning:** the paths a login may read, no read, a saved login, "every change asks", and a card where a warning means nothing is approved. The kit draws the ordinary case.
  - **Warnings** are a row with the amber triangle and full-strength text, never small print: private data in the chat, outside content read before asking, a request that didn't start with the owner, and an address with international characters. `approval-browser-on` shows one.
  - **More** on the key card holds the name, preset, site, port, header, header template and paths. If the request itself sets a port or paths, "Only for" shows them too (`api.example.com:8443/v1`), so nothing that limits or widens the key is hidden. An error opens More when the field is in there.
  - **Site addresses** are always in full and in monospace. A long one wraps; it is never cut.
  - A card taller than the space scrolls inside itself, as today, and the fields are 16px so an iPhone doesn't zoom in.
- **The menu** keeps today's width, with the chat's edge showing on the right to close it, and is denser: bot rows 42px, cobot rows 36px, avatars 28px, names 16px (cobots 15px).
  - **Cobots** sit under the bot that made them, as today, joined by a thin line and with no avatar. Tapping one opens it. Helpers stay out of the menu, as today.
  - **Status is a dot at the end of the row,** as today: pulsing while it works, steady for unread. Only "Needs you" is spelled out. The words "Working", "Done" and "Asleep" are gone; the face shows those.
- **A wide screen** (44rem and up) is drawn from the app running at `7aa4604`. The sidebar, header, message box and its two pickers stay where they are.
  - **Sidebar:** bot rows stay 34px, as today. The phone's 42px would make them taller, not denser. Avatars 24px, cobot rows 28px with the thin line, and the same dots and "Needs you".
  - **Header:** the state is a word beside the name only when the bot needs the owner or MiPi is paused. "Asleep" for a bot doing nothing goes.
  - **What it can do** replaces the chips at the end of the panel under the bot's name.
- `chat-plans` is for later: the same box once MIPI-174 gives it a checklist: tapping a row's text opens the steps, and Open still goes to the bot. MIPI-174 decides what the cards hold; this shows only how they look. Line one is then the current step. The current step take the open chat's `action` colour. A Helper (MIPI-175) has no avatar anywhere.
- An avatar's box is square; the body fills the middle 70% of its width. In a list, size the body to 34 to 36px wide so it lines up with the text.
- The CSP allows these files as they are (`img-src 'self'`). Serve the sheet from MiPi's own origin.
