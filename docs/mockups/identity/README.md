# Mockup: MiPi's new identity (MIPI-223)

The logo, the bots' avatars and the pastel chat colours the owner approved on 24 Dec 2026, kept here so agents can run and copy them. It is **not shipped code**: nothing in `src/`, the build or the tests reads it. The plan, the open decisions and the acceptance list are in Plane, MIPI-223; where the two differ, Plane wins. Delete this folder once the issue ships.

## See it

Open `docs/mockups/identity/index.html` in a browser. No install or build. The phone screens link to each other: MiPi, Code and **+** in the menu, and the menu button back.

| Screen                                              | Shows                                                               |
| --------------------------------------------------- | ------------------------------------------------------------------- |
| `phones`                                            | Three phones side by side, dark and light. Start here.              |
| `menu`, `chat`, `approval`, `new-bot`, `chat-light` | The phone app, on the real MIPI-168 layout                          |
| `moods`                                             | Every mood, one button each                                         |
| `family`                                            | The eight shapes and colours together                               |
| `logo`                                              | The logo on light and dark, the app icon and the flat mark, by size |

`images/` has a still of each, and `images/moods-strip.png` shows the moods side by side. With Claude, the live canvas is <https://claude.ai/artifact/VEHfZn9At1XPBm1USVtVwc>, private to the owner's account; use its pages **Phone mockup**, **Family** and **Round 8**. The earlier rounds there were turned down, so don't copy from them.

## What is here

| File                                     | What it is                                                                        | In the app                      |
| ---------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------- |
| `assets/avatars.webp`                    | The bodies without eyes: 8 shapes down, 8 colours across, 400px each, transparent | Copy                            |
| `assets/tokens.json`                     | The colours, by name, in the sheet's column order; the shapes in its row order    | Copy the values                 |
| `assets/icons/`                          | App, maskable and Apple touch icons                                               | Replace `public/icons/*.png`    |
| `assets/favicon.svg`                     | The flat mark with larger eyes, for a browser tab                                 | Replace `public/icons/mipi.svg` |
| `assets/mark.svg`, `assets/wordmark.svg` | The flat mark, and "MiPi" as outlines (Onest 650, SIL Open Font License)          | Copy                            |
| `assets/outlines.json`                   | Each shape as one SVG path, for a flat fallback                                   | If needed                       |
| `face.js`                                | How an avatar moves: moods, springs, blinks                                       | Port to `src/client/`           |
| `render/render.py`                       | Draws `avatars.webp` and the outlines again, the same to the pixel                | Leave out                       |
| `mockup.js`, `mockup.css`, `screens/`    | The mockup's own plumbing, with sample chats and bots                             | Never port                      |

## The avatar

**One rule:** every bot has the same body, satin finish and eyes. Only the top edge and the colour change.

- **Shapes**, in row order: Dip (MiPi), Dome, Peak, Slope, Crown, Tabs, Crest, Flat.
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

## The colours

A chat takes its bot's colour, in place of the violet accent.

| Token         | Used for                                                       |
| ------------- | -------------------------------------------------------------- |
| `bubble`      | The owner's messages, in light and dark                        |
| `action`      | Send, Stop, and the main button of a card or sheet             |
| `ink`         | Text and icons on `bubble` and `action`, and the avatar's eyes |
| `textOnLight` | Links, focus rings and small coloured text on a light page     |
| `textOnDark`  | The same on a dark page                                        |

`ink` on `bubble` is at least 10.9:1 and on `action` at least 6.1:1. `action` on white is only 1.5 to 2.7:1, so never use it for text, a link or the only edge of a control on a light page: that is what `textOnLight` (at least 4.9:1) is for.

## Notes for the build

- Draw with one frame loop for the whole screen, never one per avatar, and only for avatars in view.
- `run` in `face.js` clamps a negative first time step. Keep that: without it "Working" could look up a glance that doesn't exist, and the eyes vanish for good.
- **One avatar in an open chat:** the small one in the header, with a body 32px wide. None beside messages, in the working line, on another bot's status line (a dot in that bot's colour, its name and what it's doing) or on an approval card. The owner found more than one bloated.
- An avatar's box is square; the body fills the middle 70% of its width. In a list, size the body to 34 to 36px wide so it lines up with the text.
- The CSP allows these files as they are (`img-src 'self'`). Serve the sheet from MiPi's own origin.
