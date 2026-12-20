# Mockup: the native phone look and Modern (MIPI-168, MIPI-169)

A working drawing with sample data, kept here so agents can run what the owner approved. It is **not shipped code**: nothing in `src/`, the build or the tests reads it. The rules to build from are in [`docs/web-redesign.md`](../../web-redesign.md), "MIPI-168 and MIPI-169"; where the two differ, that file wins. Delete this folder once both issues ship.

## Run it

After `pnpm install`:

    node docs/mockups/native-and-modern/build.mjs

Then open `docs/mockups/native-and-modern/dist/index.html` (git-ignored; not the `dist/` at the repo root, which is the real client) and switch between PC and Phone at the top. On the phone, drag with the mouse as you would a finger and hold a message for its menu. Settings → Appearance switches between MiPi and Modern. On a PC only Modern is drawn: MiPi there stays the app as it is.

It builds the real client with the files in `src/` standing in for their namesakes in `src/client/`. They were copied at `d1b8758`; if the client has moved on and the build breaks, check out that commit.

## What is in `src/`

| Files                                                                         | What they are                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `Sheet.tsx`, `pan.ts`, `ModelPane.tsx`, `BotSheet.tsx`, `native.css`          | New: sheets, the drag helper, the model picker, bot settings, the MiPi look    |
| `Composer.tsx`, `ChatHeader.tsx`, `Sidebar.tsx`, `NewBotForm.tsx`, `touch.ts` | Redrawn for MIPI-168; also branch for Modern                                   |
| `Modern.tsx`, `BotsHub.tsx`, `modern.css`, `modern-wide.css`                  | Modern only (MIPI-169)                                                         |
| `style.ts`, `StylePicker.tsx`                                                 | The design choice and its picker (MIPI-169)                                    |
| `ChatSession.tsx`, `Transcript.tsx`, `SettingsPanel.tsx`, `QuickSwitcher.tsx` | The real files with small edits: diff them against `src/client/`               |
| `usePiSession.ts`, `botSample.ts`, `main.tsx`, `../boot.js`, `../frame.js`    | Mockup only: sample data, in-memory links, the preview frame. Never port these |

## Before copying code out

- The stand-ins replace components for every screen size. The real ones must keep today's desktop layout.
- The sample data never exercises hold alerts, queued messages, **Send now**, the read-only banner or partial capabilities.
- `BotSheet.tsx` has a made-up Calendar page under Plugs (`PLUG_ACTIONS`, `plugs`). Leave it out, as MIPI-168 says.
- `touch.ts` copies with `document.execCommand` and builds its menu with `innerHTML`, and `NewSideChat` in `Modern.tsx` ignores `Esc` and leaves the app behind it live. The spec says how the real ones work.
- `BotSheet.tsx` leaves out the "It can use" tool list that `ConversationDetails.tsx` has.
