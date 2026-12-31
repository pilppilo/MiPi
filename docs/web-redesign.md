# Web UI Redesign Spec (MIPI-128)

Engineering, boundary, and behavioural specification for replacing MiPi's `D · Spaces` web shell (MIPI-35) with the calmer, professional app layout approved in **MIPI-128**.

- **Reference design:** [MiPi web UI redesign](https://claude.ai/artifact/713ZJSkQph9kE8Ami9xYTY) (artifact source `1796779742-c1bb`, `"Try it"` artboard for chat/sidebar). MIPI-130 screens are on its "Settings & Workbench (MIPI-130)" page (source `1796803988-36e5`); this file carries everything needed from them.
- **Why this file exists:** coding agents run in headless VMs and cannot open `claude.ai` artifacts. Every architectural rule, interaction contract, locked decision, and visual token needed to implement MIPI-128 through MIPI-134, MIPI-168 and MIPI-169 lives here before code starts.

## Scope and implementation order

Land in this order so core contracts, extensions, the DOM-free session core, and React views stay separated:

| Order | Issue(s)                                                              | Layer(s)                                                                                                  | Summary                                                                                                                                                                                                                                       |
| ----- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | **Spec prep** + **MIPI-32 (extension part)**                          | `docs/`, `src/extensions/builtin/{memory,reminders}`                                                      | Repo-local redesign spec (`docs/web-redesign.md`); land `memory` prompt/tool wording and `reminders` result wording in their own extension-only PR.                                                                                           |
| 1     | **MIPI-71 (Part A)**                                                  | `src/agent/`, `src/protocol.ts`, `src/client/session/`                                                    | Lock `conversation.stop`, `prompt.submit` `mode`, `run.control` capability, queued-input origin metadata, multi-door `onAbort: "keep"` / withdrawal rules, and `SessionClient` support before building the new composer.                      |
| 2     | **MIPI-129** + **MIPI-108** + **MIPI-32 (UI)** + **MIPI-71 (Part B)** | `src/client/session/`, `src/client/`                                                                      | Chat screen and flat sidebar, in-memory per-bot drafts and optimistic send in `SessionClient`, `ChatSession.tsx` split, generic quiet tool rows, desktop/touch Enter rules, and composer Stop/Steer controls.                                 |
| 3     | **MIPI-133**                                                          | `src/client/session/platform.ts`, `src/client/platform/web.ts`, `public/manifest.webmanifest`, header CSS | Unread badge (`setBadge`), window title (`setTitle`), and `window-controls-overlay` title bar while MIPI-129's slim header is fresh.                                                                                                          |
| 4     | **MIPI-131**                                                          | `src/client/session/`, `src/client/`                                                                      | `Ctrl/Cmd+K` quick switcher over bots and side chats with pure ranking in `src/client/session/` and an extensible section/provider list.                                                                                                      |
| 5     | **MIPI-130** + **MIPI-71 (Workbench Stop)**                           | `src/client/`, `Platform.storage`                                                                         | Restyle Settings, Workbench, and forms (drawn; see "MIPI-130: Settings, Workbench and forms" below), add light/dark/system switch, preserve all capability gates, and add Stop to running Workbench tasks.                                    |
| 6     | **MIPI-132**                                                          | `src/agent/`, `src/extensions/builtin/history-search/`, `src/protocol.ts`, `src/client/`                  | Extract pure read-only entry scanner into core, keep `history-search` extension as a thin model/subagent wrapper, add archived visibility scope and jump-to-entry loading, and plug submit-only search into `Ctrl/Cmd+K` behind a capability. |
| 7     | **MIPI-134**                                                          | `src/agent/delivery.ts`, `src/doors/`, `public/sw.js`, Worker secrets, DB fixture                         | Multi-door `Delivery.tellOwner` fan-out, VAPID secrets, SSRF-checked subscription storage (`pnpm fixture:capture`), `WakeSource` outbox, and `sw.js` push listeners with no fetch/cache handler.                                              |
| 8     | **MIPI-168**                                                          | `src/client/`                                                                                             | Native phone look for the MiPi design: message box, model sheet, drawer, bot settings, gestures. Desktop unchanged (see "MIPI-168 and MIPI-169" below).                                                                                       |
| 9     | **MIPI-169**                                                          | `src/client/`, `src/client/session/`, `Platform.storage`                                                  | The Modern design for phone and PC, and the picker to switch from MiPi. After MIPI-168.                                                                                                                                                       |

## Architectural invariants

Every PR in the redesign must preserve MiPi's enforced boundaries (`scripts/check-boundaries.ts`, `.oxlintrc.json`, `docs/development.md`):

1. **One agent, many doors.** No agent policy, admission logic, or prompt formatting moves into `src/client/`.
2. **DOM-free session core (`src/client/session/`).** Compiles under `tsconfig.session.json` with no React, DOM, `window`, or `localStorage` globals. In-memory per-bot drafts, optimistic sends, palette filtering/ranking, and badge/title triggers live here; host capabilities sit behind `Platform` (`src/client/session/platform.ts`).
3. **No secrets in `Platform.storage`.** `PlatformStorage` stores only non-sensitive UI conveniences (read markers, theme choice). Vault values, tokens, keys, and **chat drafts** never touch `Platform.storage` (a draft can contain a pasted key or password; see Decision 9).
4. **Capability-gated extensibility (carried over from MIPI-35 / COD-246).** Chat (bots list, transcript, composer, reconnect, and hold alerts) is always available. Every optional surface is gated on advertised capabilities and must vanish cleanly when absent (`test/chat-session-capabilities.test.tsx`):

| Surface                                                   | Capability id                                                       | Where gated                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Workbench space + activity status                         | `activity`                                                          | `src/client/spaces.ts`, `Workbench.tsx`, `ChatSession.tsx`         |
| Approval cards + dots + banners                           | `approvals`                                                         | `ApprovalCard.tsx`, `ChatSession.tsx`, `Workbench.tsx`             |
| Settings -> Usage                                         | `usage`                                                             | `SettingsPanel.tsx`, `SettingsUsageSection.tsx`, `ChatSession.tsx` |
| Settings -> Models & Providers + composer thinking picker | `models.configure`                                                  | `SettingsPanel.tsx`, `SettingsModelsSection.tsx`, `Composer.tsx`   |
| Settings -> Vault (+ optional providers)                  | `vault`                                                             | `SettingsPanel.tsx`, `SettingsVaultSection.tsx`                    |
| Settings -> Diagnostics                                   | `diagnostics`                                                       | `SettingsPanel.tsx`, `DiagnosticsSection.tsx`                      |
| Bot Look editor                                           | `bot.avatars`                                                       | `LookEditor.tsx`, `ChatSession.tsx`                                |
| Stop & Steer controls (MIPI-71)                           | `run.control`                                                       | `Composer.tsx`, `Workbench.tsx`, `SessionClient`                   |
| Box of what works for the open chat (MIPI-157, MIPI-245)  | `workers`                                                           | `WorkerStatusBar.tsx`, `ChatSession.tsx`, `SessionClient`          |
| Past message search (MIPI-132)                            | `history.search`                                                    | `Ctrl/Cmd+K` palette, `SessionClient`                              |
| Web Push toggle (MIPI-134)                                | `web.push` _(proposed; advertised only when VAPID secrets are set)_ | Settings, `SessionClient`                                          |

**Hold alerts (not behind a capability):** pause and cap alerts from `session.snapshot`'s `holds` (MIPI-82, MIPI-126) render in the sidebar on wide screens and above the chat on a phone. The redesigned shell must keep both placements.

5. **No extension tool names hardcoded in chat rendering.** Quiet tool-row folding in `src/client/Transcript.tsx` uses tool metadata (`names.ts` / `options.list` labels, status, and generic summary fields), never `if (call.name === "schedule")` branches.
6. **CSP-safe fonts and assets.** `public/_headers` blocks external font hosts and `data:` fonts (`default-src 'self'`). Bundle Inter with `@fontsource-variable/inter` (matching `@fontsource-variable/manrope`); `vite.config.ts` keeps `.woff2` files un-inlined (MIPI-127, checked by `scripts/check-spa-csp.ts`).
7. **Service worker invariant (`public/sw.js`).** Never add a `fetch` handler or shell cache as part of MIPI-128..134; Cloudflare Access expiry must always hit the network.

## Behavioural and interaction contract

### Pass/fail rules (every screen)

- **Immediate send lifecycle:** submitting a message renders it in the transcript immediately (optimistic entry in `SessionClient` reconciled once the committed `UserEntry` arrives), shows a `Thinking` state while waiting for tokens/tools, then streams the reply. Stop works while active.
- **Running-composer controls:** when a reply is running and the composer is empty, show **Stop**. When the composer has text while a reply is running, show both **Stop** and **Send** (on touch keyboards Enter inserts a newline, so a visible Send button is required).
- **Locked shell, single scroll container:** header and composer stay fixed; only the transcript scrolls. Scroll stays pinned within `48px` of the bottom; scrolling up disables auto-scroll pinning and is never overridden by incoming tokens or layout shifts.
- **Per-bot isolation:** each conversation keeps its own **in-memory** draft in `src/client/session/` (Decision 9: survives switching bots, clears on page reload, never written to `Platform.storage`) and continues running in the background when you switch away. Switching to MiPi via Diagnostics "Ask MiPi" populates MiPi's in-memory draft without clobbering other bots' drafts.
- **Quiet message chrome:** copy and fork actions always show on the last reply, and stay quiet until hover or focus-within on older replies. Tool rows fold into a single quiet line by default; enabling **Show system entries** reveals full `ToolRequest` / `ToolExecution` cards and message stamps.
- **Errors shown once:** connection, command, and run failures render clearly in one place without duplicate banners or raw stack traces.
- **Motion and selection:** panels, drawers, and menus transition in under `200ms` (`180ms` for sidebar and panels) and turn off completely under `prefers-reduced-motion: reduce`. Two exceptions, decided on MIPI-130 to match a phone app: the phone Settings sheet (`420ms`) and page pushes (`300ms` phone, `260ms` desktop). Both use a fast-start curve, so they respond at once. App chrome (sidebar, header, buttons, badges, toolbars) sets `user-select: none`; transcript prose, code blocks, and inputs remain selectable.

### Keyboard and `Esc` handling

| Shortcut                   | Context                              | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Enter`                    | Desktop composer (not IME composing) | Sends message (MIPI-108). While a run is active, the agent reads it soon (MIPI-157).                                                                                                                                                                                                                                                                                                                                                                        |
| `Shift+Enter`              | Desktop composer                     | Inserts newline.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `Ctrl+Enter` / `Cmd+Enter` | Desktop composer                     | Continues to send (MIPI-108).                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Enter`                    | Touch / coarse-pointer keyboard      | Inserts newline; send button sends (MIPI-108).                                                                                                                                                                                                                                                                                                                                                                                                              |
| `Ctrl+K` / `Cmd+K`         | Global (any screen)                  | Toggles quick switcher (MIPI-131).                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `Esc`                      | Global                               | **Close the topmost open layer** (for example, an open picker/menu inside Settings closes that menu before closing Settings). **Stop the active run only when no overlay, menu, modal, or drawer is open.** Ignore `Esc` while an IME is composing (`event.isComposing` / `event.nativeEvent.isComposing`) or when a focused control already handled it (`event.defaultPrevented`), so cancelling a composition or dismissing a control never aborts a run. |

Update `aria-keyshortcuts` on the composer and verify other composers (Workbench, Vault forms) follow the same desktop/touch Enter rules.

## Client module layout (MIPI-129 decomposition)

MIPI-129 split `src/client/ChatSession.tsx` (1,877 lines) into these files, so subsequent PRs touch isolated ones:

- `src/client/session/` (DOM-free):
  - `drafts.ts`: in-memory per-conversation draft map (no `Platform.storage` persistence; survives bot switches, clears on reload so pasted secrets never touch `localStorage`).
  - `session-state.ts` / `session-client.ts`: optimistic pending user message reconciliation, `stopConversation()`, `submitPrompt(..., { mode })`, withdrawn-input restoration into the stopped conversation's in-memory draft (which may not be the open one, and keeps any text already typed there), and distinct-conversation unread/approval totals for `Platform.setBadge` / `Platform.setTitle`.
  - `switcher.ts` (MIPI-131): pure filtering and ranking over bots, cobots, side chats, and pluggable search providers.
  - `platform.ts` (MIPI-133): add optional `setBadge?(count: number): void` and `setTitle?(title: string): void`.
- `src/client/` (React views):
  - `ChatSession.tsx`: thin shell coordinator (routing, topmost-layer `Esc` stack + `Ctrl/Cmd+K`, capability wiring, hold-alert placement).
  - `Sidebar.tsx`: flat desktop sidebar + narrow-screen drawer, bot list with each bot's cobots, side chats, unread/activity/approval indicators, desktop hold alerts, touch Search trigger (drawer only, MIPI-131), and Settings entry in the sidebar footer.
  - `ChatHeader.tsx`: slim header (bot mark/name, space switch when `activity` is advertised, status/controls, `env(titlebar-area-*)` ready for MIPI-133).
  - `Composer.tsx`: narrow-column composer, desktop/touch Enter handler, open-conversation model picker and `models.configure`-gated thinking picker, Stop (when empty and running) and Stop + Send (when non-empty and running).
  - `Transcript.tsx`: narrow reading column, phone hold alerts above chat, waiting messages, Seen, the activity line (MIPI-157), quiet copy/fork actions (always visible on the last reply), generic folded tool rows.
  - `ConversationDetails.tsx` (the bot panel's model, thinking, toolkit and context options), `NewBotForm.tsx` and `HoldAlerts.tsx` (drawn by both the sidebar and the chat header): split out with the views above.
  - `QuickSwitcher.tsx` (MIPI-131): `Ctrl/Cmd+K` dialog consuming pluggable sections (Bots & Chats first; submit-only `"Search messages for …"` row in MIPI-132).

## Cross-layer contracts for follow-on issues

### MIPI-71 — Stop and Steer (Part A before MIPI-129)

- **Protocol (`src/protocol.ts`):**
  - Advertise `run.control` in `CORE_CAPABILITIES`.
  - Add `conversation.stop` and optional `mode?: "followUp" | "steer"` on `prompt.submit`; validate in `parseClientCommand`; refuse on archived conversations.
  - Add `queued.steer` for **Send now**, and `withdrawable` on `queuedInputs`: true for owner web inputs, false for Telegram, reminder, relay, and bot inputs (those submitted with `onAbort: "keep"`). It is a display hint; core checks the real origin.
- **Send now (withdraw and steer in one commit, ledger L18):**
  - The web app offers no **Send now** since MIPI-157; the command stays for tabs open on an older version. It works only on queued inputs sent by the owner from the web door, and core enforces the same web-owner check.
  - In one commit, take the queued input out of `pi.inbox`, admit its text **without its stamp** as a `steer` under a new request id (core stamps it once), then settle the old input. If a run already took it, or it has finished, refuse and send nothing.
  - One commit means no failure can lose the text or send it twice. `Submission.abort` is not used: it is a commit of its own, and tools have no submission handle.
- **Core multi-door Stop & Archive (`src/agent/`):**
  - Reuse `abortConversation` (`src/agent/pi/durable.ts:92`).
  - Inputs whose sender cannot take them back (Telegram, relay, reminders, bot messages) are submitted with `onAbort: "keep"`. Stop withdraws `web:` inputs and returns the owner's text to the stopped conversation's in-memory draft.
  - Kept inputs do not start by themselves. After a Stop, an empty `app.queue-resumed` write starts them (ledger L19). A `continue` would join the run's inputs, and a reminder's run would escape the daily run cap. Archiving withdraws kept inputs in its own commit.
- **Contract tests (`test/contract.test.ts`):** verify stop, steer during a tool round, steer during text-only streaming, Send now (moved once, unstamped; refused once a run took it), `onAbort: "keep"` queue restart after Stop, archive withdrawal of kept inputs, and answer settlement (`reconcileAnswers` in `src/agent/answers.ts`) when a web steer hits a run started by Telegram or a reminder.

### MIPI-132 — Search past messages

- **Core extraction:** move the pure read-only scanner (`searchConversations`, snippet builder, `ConversationMatch`) from `src/extensions/builtin/history-search/search.ts` into core (e.g., `src/agent/history-search.ts` beside `src/agent/visibility.ts`).
- **Visibility scope:** add a new scope in `src/agent/visibility.ts` for owner search with archived conversations included (active owner conversations remain the default; subagent conversations stay excluded).
- **Extension stays thin:** `src/extensions/builtin/history-search/` imports core's scanner and keeps only `search_history`, its subagent helper, `untrustedTools`, skipping turns that invoked `search_history` (to avoid model self-citation loops), and `inheritOrigins` egress-lock tainting.
- **Web door reads directly:** protocol search command (behind `history.search`) calls core's scanner directly — no subagent, no model cost, and **no egress-lock tainting**. Owner search runs **on submit only** (never while typing), triggered from a `"Search messages for …"` row in `Ctrl/Cmd+K` (since `Enter` already opens the top bot/chat match), with a hard match cap. Owner search includes turns that called `search_history` rather than hiding them from the owner.
- **Jump-to-entry:** add a protocol method to load a transcript window around a target `entryId` (or page backward up to it) so jumping to an older hit renders and scrolls to it.

### MIPI-134 — Web Push notifications

- **Delivery fan-out:** `webDoor` (`src/doors/web/index.ts`) registers `kind: "web"` (`canPush: false`) as the fallback transcript destination, and `Delivery.tellOwner` (`src/agent/delivery.ts:147`) currently stops at the _first_ push-capable adapter. Extend core `Delivery` for multi-door owner fan-out (or separate transcript storage from push channels cleanly in `src/doors/`) rather than flipping `kind: "web"` to `canPush: true`.
- **Security & persistence:** check push endpoint URLs via `src/agent/outbound.ts` (`refusedUrl`), send via a `WakeSource` outbox with Web Crypto (VAPID JWT + RFC 8291 `aes128gcm`), prune `404`/`410` endpoints, default to redacted payloads (`"New reply from <BotName>"`), and run `pnpm fixture:capture` for the new Durable Object document schema.

## Visual tokens and layout metrics

Exported from artifact `713ZJSkQph9kE8Ami9xYTY` (source `1796779742-c1bb`), incorporating all 6 approved corrections and baseline fallbacks for values the artifact omits.

### Colours (light / dark)

| Token / Role                             | Light                      | Dark                       | Notes                                                                                                                                                              |
| ---------------------------------------- | -------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--side` (flat sidebar)                  | `#f4f4f6`                  | `#161619`                  | Flat sidebar background                                                                                                                                            |
| `--bg` (page / main surface)             | `#ffffff`                  | `#1d1d21`                  | Also `<meta name="theme-color">` (`#ffffff` / `#1d1d21`) and, for the phone's dark `#151517`, `manifest.webmanifest` `background_color` / `theme_color` (MIPI-230) |
| `--ink` (primary text)                   | `#1a1a1f`                  | `#ececf0`                  | Body and headings                                                                                                                                                  |
| `--muted` (secondary text)               | `#65646e`                  | `#a2a1ab`                  | Labels, metadata, timestamps                                                                                                                                       |
| `--line` (hairline border)               | `#e6e5ea`                  | `#303036`                  | Dividers, borders                                                                                                                                                  |
| `--soft` (soft fill)                     | `#f1f0f4`                  | `#27272c`                  | Buttons and chips. The owner's messages are `--bot-bubble` since MIPI-226                                                                                          |
| `--sel` (hover / selected row)           | `#e7e6ec`                  | `#2e2e34`                  | Active and hovered sidebar/menu rows                                                                                                                               |
| `--accent` (focus ring, activity dots)   | `--bot-text-on-light`      | `--bot-action`             | Focus outlines and activity indicators, from the bot's color (MIPI-226, below)                                                                                     |
| `--accent-fill` (primary action buttons) | `--bot-action`             | `--bot-action`             | Send, Stop and Allow, with `--bot-ink` on them                                                                                                                     |
| `--link`                                 | `--accent`                 | `--accent`                 | Hover is mixed 30% towards `--ink`                                                                                                                                 |
| `--danger` (kept from baseline)          | `#b4261f`                  | `#ff8a80`                  | Not defined in artifact; retain baseline                                                                                                                           |
| Connected dot                            | `#1a9a55`                  | `#1a9a55`                  | Same in light and dark                                                                                                                                             |
| Bot marks                                | `bot-colors.ts` (MIPI-225) | `bot-colors.ts` (MIPI-225) | Artifact's `#4a41c4`, `#0f766e`, `#9a3412` are sample placeholders only                                                                                            |

**A chat's color (MIPI-226).** Four variables, `--bot-bubble`, `--bot-action`, `--bot-ink` and `--bot-text-on-light`, come from a hue (`bot-colors.ts`), and `styles.css` makes the accents from them. `chat-colors.ts` puts them on the page in MiPi's color (jade until the session loads) and on the open chat in its bot's:

- A cobot's chat, and a helper's, follow the bot they work for. A side chat has MiPi's color.
- The owner can give a purpose bot's chat MiPi's color instead (Appearance → Chat color, `chatColor: "mipi"` on its look). The mark keeps its own.
- What a chat draws on `document.body` (a sheet, a menu, a held message) doesn't inherit from it: spread `useBotColors()` on its outermost element.
- `--bot-action` is too faint on a light page for text or the only mark of a control: use `--accent` there.

### Typography

- **Body (`--font`):** `"Inter Variable"`, bundled via `@fontsource-variable/inter` (**Correction 3:** Google Fonts is blocked by CSP `default-src 'self'`), weight `400`, `15px / 1.6` (phone `15px / 1.55`); emphasis `500` and `600`.
- **Names (`--font-names`):** `"Manrope Variable"` (`@fontsource-variable/manrope`): header name `600` `15px` (phone `16px`); empty state `600` `22px`; bot marks `700` `11px`.
- **Wordmark (MIPI-231):** `MiPiWordmark` in `marks.tsx`, "MiPi" as SVG outlines (Onest 650), so it loads no font. It stands alone at the top of the menu, `20px` high (phone `26px`), on the line where the icons and headings start: the Dip there is MiPi's own bot.
- **Mark (MIPI-227):** `MiPiMark`, the jade Dip, at `40px` in Settings and as the app's icons. It stays the jade Dip whatever look MiPi's bot has.
- **App icons (MIPI-227):** the Dip on mint, `public/icons/mipi-dip-*.png`. A changed icon needs a new file name, because Chrome only looks again when the manifest's `icons` entry changes. On Android, Chrome paints an installed app's window (seen behind a moving keyboard), navigation bar and splash with the manifest's two fixed colors, which can't follow the theme, so they are the dark ones (MIPI-230). `mipi.svg` is the browser tab's, and `mipi-dip-badge-96.png` the white silhouette Android shows in the status bar.
- **Monospace (`--mono`, kept from baseline):** `ui-monospace, "SF Mono", Menlo, Consolas, monospace`.
- **UI scale:** `13px` for header status, tool rows, and composer pickers; `12px` for section labels, `Draft` tag, connection status, and shortcut hints.
- **Touch inputs (Correction 5):** `16px` text in composer and palette inputs on touch devices so iOS does not zoom on focus.

### Layout geometry

- **Wide / narrow breakpoint (kept from baseline `WIDE_LAYOUT`):** `44rem`.
- **Sidebar:** `248px` wide, `12px` padding, collapses to `0`. Rows `34px` high (bot rows `36px` in prototype), `10px` side padding, `10px` gap. Bot mark `24px` (MIPI-225), a Legacy one `20px`. Two lines (MIPI-230): the wordmark, avatars, headings and icons' strokes (not their boxes) start on the first, every name on the second (`56px` from the edge). Cobot rows `28px`, branched from the avatar's middle. On a phone: rows `42px`, cobots `36px`, bot mark `28px`, names at `63px`. **Correction 6:** keep **Settings** in the sidebar footer (where Desktop artboard puts it); the theme switch goes inside Settings in MIPI-130.
- **Header:** `52px` high (`56px` on phone). Activity panel `260px` wide.
- **Reading column & composer:** `max-width: 720px`, `24px` side gutters (`16px` on phone). Gap between turns `20px` (`16px` on phone), within a turn `10px`.
- **Messages:** owner bubble max `80%` wide, `10px 16px` padding; assistant replies have no bubble.
- **Composer & controls:** composer padding `12px 12px 10px 16px`, max textarea height `10rem` (kept from baseline). Send/Stop `34px`. Picker buttons min `32px` high. Approval buttons `36px`. Message actions `28px`. Tool row min `28px`. **Correction 5:** `44px` (`--touch`) tap targets on touch/coarse-pointer devices.
- **`Ctrl/Cmd+K` palette:** `460px` wide (`max-width: calc(100% - 32px)`), `110px` from top, `8px` padding, backdrop `rgb(0 0 0 / 30%)`.
- **Icons:** `24` grid, stroke `1.7`, round caps and joins; `16px` in sidebar, `18px` in header, `20px` on phone.

### Radii and shadows

- **Radii:** `6px` marks; `8px` buttons, rows, tool detail; `9px` Send/Stop; `10px` picker menu; `14px` approval card and bar of working bots; `14px` palette; `16px` composer and owner bubble.
- **Shadows:** composer `0 4px 16px rgb(0 0 0 / 6%)`; picker menu `0 10px 30px rgb(0 0 0 / 18%)`; palette `0 20px 60px rgb(0 0 0 / 30%)`.

### Motion

- Hover and message actions: `120ms`.
- Press feedback: `80ms`, `scale(0.97)`.
- Menus and palette: `140ms ease-out` from `scale(0.98)`.
- New message entry: `180ms ease-out`, translate up `6px`.
- Sidebar and panels: **`180ms ease`** (**Correction 4:** tightened from `200ms` to meet the under-`200ms` pass/fail rule).
- Activity dot: pulses every `1s` to `25%` opacity.
- Settings (MIPI-130): phone sheet `420ms cubic-bezier(.32,.72,0,1)`; page push `300ms` (phone) / `260ms` (desktop) `cubic-bezier(.25,.9,.3,1)`; switch `200ms`. Details in "MIPI-130: Settings, Workbench and forms".
- `prefers-reduced-motion: reduce`: disables all transitions and animations.

### Built without a drawing (MIPI-129)

- **Bar of working bots (MIPI-157, MIPI-228, `workers`):** a flat box above the message box and as wide, `14px` corners and one thin edge, a `52px` row for each bot working for the open chat (a purpose bot first of all, or a bot's own cobot). Its mark: a ring that turns while it works, a still amber dot while it waits for the owner, a gray ring in the queue. First line: the bot's name and what it is doing now, from the tool it runs (`names.ts`: "is reading web pages", else "is using" and the tool's name), or "is thinking", "is waiting its turn", "needs your yes", "is stopping". Second line: its task, with "· 2 more" for the chat's other tasks there. **Open** goes to the bot's chat, and Back returns. The square stops everything this chat gave the bot, and the bot stays available. If the task only waits while the bot does something else, only the task goes. The bar never shows what a bot does for anyone else, and it goes when the work does. **Plans (MIPI-174, `plans`):** a row whose bot has a plan names the step it is on instead ("Research · Compare noise levels") and starts its second line with the count ("2 of 5"; a dropped step doesn't count). Waiting, stopping and "needs your yes" still come first. The row's text opens and closes the list, at the current step; the row stays in sight while a long list scrolls. The open chat's own plan is a row above the bots', with no Open or Stop: a finished one says "Plan done" with a check while the answer is written. A plan is there only while the work it was made for goes on (MIPI-282, below).
- **Approval cards (MIPI-228):** one flat frame for all five (`ApprovalCardParts.tsx`): `14px` corners, thin lines, a row for each fact, the buttons last. A warning is a row with an amber triangle at full strength, never small print. A reason is a warning unless its code is on the short list of routine ones (`ApprovalCard.tsx`), so a new code warns. A PC's card gives its folders a row of their own and warns with the rest of its reason. It can't show the first command: it approves a stretch of time, so the agent never sends one. The key card's seldom changed fields are under More; a port or a path shows beside the site too. Site addresses are whole, in monospace, and wrap.
- **What a bot can do (MIPI-228):** `BotCapabilities.tsx`, a box closed at first with a one-line summary. Open, a row for each group of `names.ts` the bot has a tool of, then "Other tools" for any in no group. Tapping a row names its tools. The last line says what is off for the bot (its computers) and opens the setting. A bot with no tools "Only chats".
- **Status words (MIPI-228):** in the menu and beside the open bot's name only "Needs you" is a word, and "Paused" beside the name. Work and unread messages are dots in the menu, one a row, the most pressing. A cobot or a side chat has no face, so its header also says "Working" or "Waiting". A screen reader still hears each state. Connection problems stay as words.
- **Stop on a bot that works for another (MIPI-157):** the bot's own chat and the Workbench stop what it is doing now; what waits there runs next. Either way, unread messages go back to that bot's draft, and the chat that handed out the work is told.
- **Just Send (MIPI-157, replaces the composer's queue rows, Queue for later and Send now):** one Send, with no modes. A message sent while a reply runs shows in the chat at once, below the reply, and the agent reads it soon.
  - **Waiting messages** (`pendingRows` in `sending.ts`) stand in the order they will be read: the owner's, what is still on its way, then what waits for the run's end (reminders, the relay, bots). A photo keeps this tab's own pictures until it is an entry; other tabs show `[Image]` until then.
  - **Seen** (`seen.ts`) stands under the owner's last message since the last reset once it is an entry, which is when a run took it. Nothing is stored or sent for it. It is beside the message, so Copy and Quote leave it out.
  - **What the agent is doing:** one line with a dot at the end of the chat: the tool it is about to use, else Thinking. A running tool has its own line with a dot, so the last line names it only when messages wait below that one.
- **Reply running, with text typed:** Send is filled and Stop beside it is grey.
- **Archived:** a strip under the header with Restore; the composer is off. **Offline:** the header says "Connecting", typing works and Send is off. **Errors:** one dismissible note over whichever screen is open. A Stop shows as a quiet "Stopped".
- **Bots and cobots (MIPI-136):** each bot's cobots, the workers it made with `create_cobot`, branch under it in the bot list. Conversations a bot's own tools made (helpers) aren't in the sidebar: the Workbench shows their work, and their activity, unread and approval dots roll up to their bot.
- **Side chats (MIPI-136):** the owner's own chats, under no bot, in a **Side chats** list after the bots. **New side chat** asks for a name. A side chat gets everyday tools on its profile, never the Vault's or a bot's, and is archived and restored on its own.
- **Pickers:** MiPi's anchored choice menu, shared by desktop and phone. It opens above the control when space below is tight.
- **Fork** stays off on the web until a fork is a side chat (COD-200): today it would open a chat the sidebar can't list.
- **`Esc`** is left to the field in any input or text area but the composer, so it never drops a half-filled form. An open choice menu takes the first `Esc` itself.

### MIPI-130: Settings, Workbench and forms

Drawn on 9 December 2026 and approved by the owner. The reference is the **Claude app's own Settings** (the owner's screen recordings): plain rows in soft filled groups, values on the right, editing on its own page, no outlined boxes and no web-form look. The drawings are on the artifact's "Settings & Workbench (MIPI-130)" page. "Phone · Settings (clickable)" and "Settings (clickable)" show the motion. Where a drawing and this section differ, this section wins.

#### The building blocks

| Block                             | Desktop                                                                                                                                                                                   | Phone / touch                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **Group**                         | Background `--group`, no border, radius `14px`, `overflow: hidden`, `12px` between groups.                                                                                                | Radius `16px`, `14px` between groups.                                      |
| **Group caption** (above a group) | `13px` `--muted`, sentence case, `margin: 26px 14px 8px`. Never uppercase.                                                                                                                | `margin: 22px 16px 8px`.                                                   |
| **Footnote** (below a group)      | `13px` `--muted`, line height `1.5`, `margin: 8px 14px 0`. Says what a setting does; never a heading.                                                                                     | `margin: 8px 16px 0`.                                                      |
| **Row**                           | Min height `48px`, padding `0 14px`, `15px` text, one line. Icon `18px` (stroke `1.6`), gap `12px`.                                                                                       | Min height `52px`, padding `0 16px`, `16px` text, icon `22px`, gap `14px`. |
| **Divider**                       | `1px --line` at the top of every row after the first, starting where the text starts: `44px` in with an icon, `14px` without. Never full width.                                           | `52px` / `16px`.                                                           |
| **Two-line row**                  | Title, then a `13px` `--muted` second line, padding `9px 0`.                                                                                                                              | `10px 0`.                                                                  |
| **Value**                         | `--muted`, right-aligned, one line. Then `›` (`14px`, `--muted` at `0.7`) for a row that opens a page, or `⌃⌄` for a choice.                                                              | `16px` chevron.                                                            |
| **Choice**                        | The shared in-app choice menu. The row shows its current value.                                                                                                                           | One anchored listbox on desktop and phone.                                 |
| **Switch**                        | `40 × 24px`, on `#34c759`, off `--sel`, thumb `20px` white; `200ms`. The whole row toggles it (`role="switch"` on the row).                                                               | `51 × 31px`, thumb `27px`.                                                 |
| **Field**                         | A row: key `120px` wide in `--muted`, then a borderless `<input>` in `--ink` filling the rest. No outline or box of its own.                                                              | Key `96px`. Keys stay short ("Client ID", not "client_id").                |
| **Action row**                    | Text in `--link`, no icon: "Add provider", "Add model", "Add login", "Add secret", "Connect Bitwarden". It sits as the last row of the group it adds to.                                  | Same.                                                                      |
| **Destructive row**               | Its own group at the bottom, `28px` above it: trash icon and text in `--danger` ("Delete secret", "Delete provider"). Asks before it acts.                                                | Same.                                                                      |
| **Pill button**                   | Height `30px`, radius `15px`, `--sel` background, `13.5px` weight `500`. Primary: `--accent-fill`, white. Disabled: `opacity 0.4`. Press: `scale(0.96)`, `80ms`.                          | Height `44px` (`--touch`).                                                 |
| **Segmented control**             | `3px` padding, radius `9px`, items `28px` high, radius `7px`, `13.5px`; the chosen item gets `--sel` and weight `500`. Used for the desktop theme switch and the Diagnostics filter only. | Not used: a choice row instead.                                            |
| **Page title**                    | `22px` weight `600`, letter spacing `-0.01em`.                                                                                                                                            | The bar title: `16px` weight `600`, centred.                               |

Every row, pill and switch shows a visible `:focus-visible` ring (`2px --accent`, inset on rows). Long text is cut with "…", never wrapped. Nothing in these screens has an outlined box, except the composer and the Look panel's popover edge.

#### Tokens added

| Token       | Light                                                | Dark      | Use                                     |
| ----------- | ---------------------------------------------------- | --------- | --------------------------------------- |
| `--group`   | `#f4f4f6`                                            | `#26262b` | Group and card fill (on `--bg`)         |
| `--hover`   | `#ececf0`                                            | `#2c2c32` | Hover on rows and the back link         |
| Switch on   | `#34c759`                                            | `#34c759` | Switch track                            |
| Meter       | track `--line`; fill `#3478f6`, from `80%` `#f5a524` | same      | Usage windows, `6px` high, radius `3px` |
| Waiting dot | `#c98a00`                                            | `#e0a100` | Approval cards and "Waiting on you"     |

`--warn` and `--warnline` go away: an approval card is a `--card` with `--card-edge` around it and `--card-line` between its rows (MIPI-228). The drawings use slightly different greys for `--muted`; the token table above wins. The old token names that Settings and Workbench still use (aliased in `styles.css`) are removed in MIPI-130.

#### Desktop Settings

- Settings replaces the chat area; the sidebar stays. Header `52px`: "Settings" (`--font-names` `600 15px`) and a round close button (`34px`).
- **Section list** on the left, `220px`, rows like the sidebar's (`34px`, `16px` icon, one line). Order: **General**, **Models & Providers**, **Vault**, **Usage**, **Diagnostics**, **Archived**. Settings opens on General. Each section other than General and Archived appears only with its capability (gates table above).
- **Content** padding `32px 40px 64px`, column `max-width: 640px` (Diagnostics `880px`).
- Switching sections is instant. Opening a row's page slides it in (`260ms cubic-bezier(.25,.9,.3,1)` from `translateX(28px)` and transparent); **back** ("‹ Vault", `--muted` text link above the title) slides the list back from `-28px`. Reduced motion: no slide.
- On an edit page, **Save** is a primary pill right of the title, disabled until something changes. Leaving with unsaved changes asks "Discard changes?" first (see Behaviour settled before the build). Switches and choices on a list (not an edit page) apply at once, with no Save.

#### Phone Settings

- Opened from the drawer's Settings row. It slides up as a **sheet**: `top: 14px`, radius `16px 16px 0 0`, `420ms cubic-bezier(.32,.72,0,1)`. The screen behind scales to `0.93`, moves down `10px`, takes radius `16px` and dims (`brightness(0.55)`).
- **Bar** `60px`: round buttons `40px` (`--glass`: `rgb(0 0 0 / 6%)` light, `rgb(255 255 255 / 9%)` dark), title centred. The root has Close (✕) on the left; every other page has Back (‹) on the left and its action (✓, Refresh, Ask MiPi) on the right. ✓ stays dim (`0.45`) until something changes, then fills with `--accent-fill`.
- The root lists the sections as rows with icons and values: Models & Providers ("1 problem" in `--danger` when a provider fails), Vault (item count), Usage ("$0.42 today"), Diagnostics, Archived (count). Theme is a row of its own with a choice.
- **Pages push** from the right: `300ms cubic-bezier(.25,.9,.3,1)`. The page underneath moves to `-30%` under a black shade at `0.35`. Pages scroll inside the sheet with `overscroll-behavior: contain`. Reduced motion: no slide or scale.

#### What each section holds

- **General:** a card row for MiPi itself (app mark `36px` radius `10px`, "MiPi", then "Connected · <lane> · <version>"). An "Appearance" group with **Theme**: a segmented System / Light / Dark on desktop, a choice row on the phone. Footnote: "Each device keeps its own theme. System follows this device's light or dark setting."
- **Models & Providers** (`models.configure`): "Providers" group, one two-line row per provider (name; "14 models · key set for this lane", or the error in `--danger`), status on the right (dot and Working / Error / Off), then "Add provider". "Defaults" group: Model and Thinking as choices that apply at once, with a footnote. "Long chats" group: "Summarise when the context fills up" switch, and a "Fine-tune" row opening a page with reserve, keep-recent and background-threshold fields.
  - **Provider page:** On switch; Key ("In the Vault" and a "Replace" link); Connection › (base URL, API, headers on their own page); an error strip in a group when the model list fails, with "Try again"; "Models" group (two-line rows, then "Add model"; a model opens its own page); "Delete provider" at the bottom.
- **Vault** (`vault`): footnote first ("No bot ever sees a password or a secret…"). "Logins" group (two-line rows: name; "user · site", and the ask policy as the value), then "Add login". "Secrets" group (name; "bots · site", policy as value), then "Add secret". "Optional sources" group: one switch row per external provider (Bitwarden today, still off by default, one toggle per provider), and "Connect Bitwarden" under it while it's on and not connected, with a footnote that says what happens meanwhile.
  - **Secret page:** Name, For, Value ("••••" and "Replace"). Footnote on how it's sent. "Who may use it": Bots ›, Sites ›, Ask me (choice), Expires (choice). Audit row ("Last used …") opening the audit. "Delete secret".
  - **New secret page:** Name, For, Value. "How it's sent": Header (choice of presets), Sites. "Who may use it": Bots ›, Ask me.
  - **New login and login pages:** Site, Username, Password; a separate group for Name with the footnote "One name per account…". "Who may use it": Bots ›, Ask me, Expires.
  - **Connect Bitwarden page:** Email, Password (the master password, "stays in this browser"). "API key": Client ID, Client secret, with a footnote saying where to find them. The server is chosen per lane (`BITWARDEN_IDENTITY_URL` / `BITWARDEN_API_URL`), never in the app.
  - Every field today's forms have stays. One that isn't drawn goes on a drill-in page in the same row style, never into a boxed form.
- **Usage** (`usage`): a one-line summary in a group ("Under today's cap: …"). One group per allowance window: name and "N% used", meter, "Resets …". A provider without usage says why in a group. "Today" rows (Spend, Bot work, On hold). "Daily caps" rows (round cap, spend cap; "100 rounds · default"), each opening its edit page with Save, **No cap** for spend, and **Reset to default** (`usage.configure`, MIPI-180). "Model usage" as a table inside a group (header `13px` `--muted`, cells divided by `--line`). Refresh is a pill on desktop, a round button on the phone.
- **Diagnostics** (`diagnostics`): Pause and Ask MiPi (primary) pills by the title. A segmented severity filter, the source filter as a choice, and a live status ("Live · 2 warnings · 0 errors"). Events in a table inside a group: time (warning times in the waiting colour), a plain-words event with its code in mono beneath, source. On the phone: two-line rows, time as the value.
- **Archived:** two-line rows (name; kind and date, or "restore <bot> first"), each with a Restore pill. The pill is disabled when the bot must come back first. A tap on the row opens it read-only.

#### Workbench

- Same language. Captions as above ("Waiting on you", "Running now", "Waiting", "Other bots").
- **Running cards:** `--group`, radius `14px`, padding `14px 16px`: a pulsing dot, the task name and duration, steps below it (done ✓, running, queued). **Stop** is a pill on the right (`--bg` on the group; `44px` on touch). It appears only with `run.control`. It sends `conversation.stop` for that card's conversation, so a side chat's card stops the side chat. The card then shows "Stopping…" in place of the pill until the run ends, also when Stop was pressed in the chat or in another tab (MIPI-178, `session/stopping.ts`). Waiting tasks have no Stop.
- **Plan** and **Working for <bot>** (MIPI-174), above "Running now": the rows of the box above the message box (`WorkerStatusBar`, `onPage`) at their full height, with the lists open. The first is the open bot's own plan, for as long as the box shows it. The second is the bots working for it; its Stop is `worker.stop`, which ends only what the bot does for this one. A cobot at work there isn't in "Running now" too; one whose work only waits still is, since it may be running something else. "Waiting" always keeps everything. The tool calls under a running card are its activity, not its plan.
- **Waiting:** one group of rows (icon, name, when it wakes). **Other bots:** two-column tiles, `--group`, radius `14px`.

#### The box above the message box (MIPI-245)

One slim row for everything at work (`WorkerBox`): `36px`, or `44px` on touch, with the mark, who does what, the step count and "+2" for the rest. A tap opens the rows, with Open and Stop; the list of a single plan opens with them. The chat's own plan alone opens to its steps right under the slim row. Who gets the row: a bot that needs a yes, the chat's own plan if it needs one, a bot at work, the chat's own plan with steps left, a bot that waits its turn, a plan with none left. **When the chat's own plan shows is the agent's to say (MIPI-282), and the same everywhere:** while the work it was written for goes on, which is the run that wrote it, the bots that run handed something to, and the run that reads their answers. Then it goes, finished or not, from the box and the Workbench alike. A message about something else, a reminder or another bot's work never brings it back; when the bot takes the old steps up again, it writes the plan anew.

#### Approval card (chat and Workbench)

A chat shows its own cards, then those of the bots working for it, while their row says "needs your yes" (`workerApprovals`, MIPI-174). They share one list below the box with the bots. The Workbench shows the same cards under "Waiting on you".

A `--group` card, radius `16px`. Top: the waiting dot, "<Bot> wants to <action>" (`15px` `600`) and the expiry on the right. Then the content quoted (`16px`) and the reason (`13px` `--muted`). Under a divider: a "Details" row › (the arguments; the value names the tool and the chat), and a borderless note row ("Add a note for <Bot> (optional)"). Then **Deny** and **Approve** pills on the right (`32px`; on a phone, full-width halves at `44px`).

#### Look panel (`bot.avatars`, MIPI-225)

On a phone, Bot settings → **Appearance**; on a wide screen, the **Look** tab of the popover from the bot's name in the header (`380px`, `--bg`, radius `18px`, shadow `0 0 0 1px --line, 0 16px 40px rgb(0 0 0 / 16%)`, padding `16px`). From the top: the mark, `96px` wide, with a Shuffle button; a **Face** or **Legacy** switch; that style's shapes, four to a row; for Legacy its letters (first letter, none, or a field for two letters or an emoji); eight colors; and a slider for any other hue. Every button is `44px` high at least, and what is picked is ringed in `--ink`. Footer: "Each pick saves at once." and a "Reset to default" link. No Save button.

**Bot marks.** A bot's mark is a **face** (dip, dome, peak, slope, crown, tabs, crest, flat) with moods, or a **Legacy** mark (squircle, circle, rounded, hexagon) with letters or an emoji. The shape alone says which. Both take their colors from the hue (`bot-colors.ts`). `resolveAvatarMood` (`avatar-mood.ts`) is the one place that picks a mood, and `face-motion.ts` draws every face from one frame loop. In an open chat only the header has one.

#### Behaviour settled before the build

- **Leaving an edit page with unsaved changes** asks "Discard changes?" (Discard / Keep editing). With no changes it just goes back.
- **Delete** asks in place: the red row becomes "Delete <name>? This can't be undone." with Cancel and Delete pills. Nothing deletes on the first tap.
- **Back:** each Settings page is a history entry, so the browser's back button and the phone's back gesture go back one page, and from the Settings root they close Settings. `Esc` does the same on desktop, after any open choice or field has handled it.
- **Pages not drawn** (compaction fine-tune, a provider's connection, add provider, edit model, edit login, the bots and sites pickers, the audit) use the same rows and carry over today's fields unchanged. No field is added or dropped.
- **Stop in the Workbench** appears only on runs in the owner's own bots and their cobots. Helper (subagent) tasks show no Stop.

#### Theme switch

- `system | light | dark`, kept **per device** in `Platform.storage` (a UI convenience, allowed by invariant 3), default `system`.
- The resolved theme sets the colour scheme on `<html>`; `system` follows `prefers-color-scheme` live. `<meta name="theme-color">` follows the resolved theme (`#ffffff` / `#1d1d21`), so the installed app's title bar (MIPI-133) matches.

#### As built (MIPI-130)

Decided during the build, where the drawings or this section left a choice:

- **General** says "Connected · <version>" without the lane: the lane isn't sent to the web door, and adding it is a protocol change for its own issue.
- **Esc in a Settings text field** goes back a page too (a page with changes asks first); an open choice menu takes the first Esc to close itself. Outside Settings, Esc is still left to the field.
- **Leaving Settings** by a bot in the sidebar or by a space asks "Discard changes?" too.
- **Pages within an edit page** (each a history entry that never asks on its own): a secret's Bots, Sites (with its approved sites), "How it's sent" (header, HTTP methods, paths, port) and Audit; a new secret's "More options" (expiry, methods, paths, port); a login's Bots, Approved sites, "How the site signs in" (every sign-in field, methods, paths, port and the note) and Audit; a provider's Connection, Available models and each model's page. They stay mounted, so the form still reads every field.
- **Ask me** reads On first use, Every time, Only for changes, or No bot may use it; the list rows keep the long names.
- **A provider's key** shows "In the Vault" or "Set for this lane" with Replace; with no key, the field itself.
- **Look panel**: redrawn on MIPI-225 (see "Look panel" above).
- **Workbench**: a card's time counts from when the screen first saw the task (the graph carries no start time).
- **Not rebuilt into rows**: the personal-vault move box and the login and missing-secret cards in chat take the new look (group fill, soft fields, pills) by style alone.

### MIPI-168 and MIPI-169: the native phone look, and Modern

Approved by the owner from a mockup on 19 December 2026 (MIPI-168, and Modern on a phone; Modern on a PC waits for review). The mockup runs from this repo: `docs/mockups/native-and-modern/`. It has sample data and shortcuts, so this section wins where they differ.

Two terms. **MiPi** is the design this file has described so far. **Modern** is a second, whole design laid out like the AI apps of late 2026. MIPI-168 changes MiPi on a phone and builds the parts both share; MIPI-169 adds Modern and the choice between them.

#### Shared parts (MIPI-168)

Below `44rem` only. Desktop keeps its layout, components and look.

- **Sheet:** rises from the bottom over a dimmed screen. `fit` is as tall as its content, floats `8px` clear of the edges, radius `38px`; `tall` reaches `12px` under the status bar and pushes the app back (scale `0.92`). It follows the finger; a drag past 40% or a flick closes it; a list inside scrolls first and only hands over at its top. `Esc` takes the topmost sheet only. Opening one blurs the field, makes the app `inert`, and gives focus back on close.
- **Sheet bar:** a `44px` round button on the left (✕, or ‹ on a pushed page), the title centred with the bot's name under it, an optional round ✓ on the right.
- **Pages in a tall sheet:** the second slides in from the right while the first steps back 28%; a swipe right takes it back.
- **Message box:** one line at rest (`54px`, radius `27px`): + and the placeholder. Focused, or holding text, pictures or an error, it opens to two lines with the model pill under the text. Send shows only when there is something to send; Stop while a reply runs; both when both apply (the running-composer rule above still holds). Pressing its buttons keeps the keyboard up. The + stays pressable on a model that can't read images and then says so.
- **Model pill and sheet:** one pill with the model's name, then its effort in `--muted`; no effort for a model with one level. It opens a `fit` sheet: models grouped by provider, each with its context size and whether it reads images, a tick on the chosen one, and Thinking pinned below as a slider with one stop per level the model takes. Each pick saves at once and the sheet stays open. Without `models.configure` the sheet has no slider.
- **Header:** no bar and no border. Menu, the bot's mark and name, and the space button float over the transcript, which fades out under them. Only "Needs you", "Paused" and connection problems are words (MIPI-228).
- **Drawer:** the chat slides aside with rounded corners and follows the finger from anywhere but the first `16px`, which is Safari's own back swipe. Settings, Search and New sit in a row at the bottom; New offers Side chat or Bot. The connection shows only when it isn't connected.
- **Bot settings:** pressing the name opens a `tall` sheet in place of the details panel: purpose, Model, Toolkit, Context, Personality, Appearance, Activity, Show system entries, and Archive, which asks in a small sheet. Everything in `ConversationDetails.tsx` keeps a home here, "What it can do" included. A cobot or side chat has Rename instead of Personality and Appearance.
- **Held message:** holding one for `380ms` lifts it over the blurred chat with Copy and Quote in reply. Only the last reply shows its actions in the transcript.
- **Menus** (`ChoiceMenu`): pop out of their control with the tick on the left; same keys and roles as today.
- **New side chat** asks its name in an alert. **New bot**, **search** and **Settings** use the same sheets and rows; search gets a ✕.

**Must keep.** None of this is in the mockup's sample data, so check each one by hand and by test:

- approval cards, hold alerts above the chat, and the read-only banner with Restore
- messages waiting in the chat (MIPI-157), and a stopped message coming back to its draft
- every capability gate, with empty and partial sets (`test/chat-session-capabilities.test.tsx`)

**Not as the mockup does it:**

- Copy uses `navigator.clipboard.writeText` from the press itself, and says so when the browser refuses. Menus are React elements, never `innerHTML`.
- Every layer (sheet, alert, menu, held message) joins the one topmost-first `Esc` order, makes what is behind it `inert`, and gives focus back. The mockup's side chat alert does neither.

**As built, first part** (the sheet, the message box, the model pill and its sheet): `src/client/Sheet.tsx`, `pan.ts`, `ModelSheet.tsx`, `sheet.css`, and a phone branch in `Composer.tsx` behind `PHONE_LAYOUT`.

- `Sheet` is the `fit` size only. The `tall` size, pushed pages and the ✓ come with the first screen that needs them, as do the phone's page colours and type.
- A sheet is drawn outside `#root` and takes `Esc` before the window's own listener, so a closing sheet never stops a reply.
- A pick shows at once and goes back if the agent refuses it, with the reason in the sheet.
- A new model gets the effort the conversation has, as far as it goes, as on desktop: a model that is gone doesn't turn it off.

**As built, second part** (header, drawer, bot settings, held messages and Settings gestures): the native layout uses the shared phone sheet and gesture helper, with a single modal stack for the portaled dialogs. Bot settings reuse the real model chooser, personality, context and tool list. The drawer and Settings swipe gestures use the existing drawer reducer and guarded Settings navigation. The phone's theme colour follows the theme and viewport media. The desktop components keep their existing layout. Real iPhone Safari and installed PWA acceptance remains the closing gate.

**As built, third part** (motion and the rest of the mockup): the second part left several screens in their desktop form and broke two movements.

- **Focus never scrolls the shell.** Focus moves while the drawer, Settings or a page is still sliding, so every call in `ChatSession.tsx` passes `preventScroll`, and what slides is cut with `overflow: clip`. `overflow: hidden` isn't enough: a browser still scrolls it to show a focused element, and the chat jumps into place instead of sliding.
- **A chat opens on its latest message.** The agent sends the last exchange first and older messages after it. Neither glides; only what is said after does. Until the older ones arrive, a short page stands at the bottom (`transcript--earlier`), so nothing on it moves. This holds on a wide screen too.
- **Nothing that slid in just vanishes.** `Sheet` gives its content a `close(then)`, and the bot settings pages (`.phone-pages`) move together, under the finger and on their own.
- **Phone pages of their own** (`BotSheetPages.tsx`, `SideChatAlert.tsx`) for Personality, Context, Toolkit and New side chat. Context keeps an explicit Save: numbers saved on leaving a field would be lost to a swipe back.
- **Hover styles need a mouse** (`@media (hover: hover)`), or a tap leaves them lit on a touch screen.
- **Differs from the mockup:** the drawer has no Chat row (every bot below opens in Chat), what a bot can do stays, and the model page keeps "Use the agent's model and effort".

#### Colours of the phone look (light / dark)

| Token                            | Light                 | Dark                  |
| -------------------------------- | --------------------- | --------------------- |
| `--bg`                           | `#ffffff`             | `#151517`             |
| `--side`                         | `#f2f2f4`             | `#0b0b0c`             |
| `--ink` / `--muted`              | `#17171a` / `#6c6c74` | `#f2f2f4` / `#9a9aa2` |
| `--soft` (bubble) / `--sel`      | `#f1f1f4` / `#e6e6ea` | `#26262a` / `#323237` |
| `--sheet` / `--group` on a sheet | `#f2f2f5` / `#ffffff` | `#1b1b1e` / `#28282c` |

The accents (MIPI-226), `--danger` and the warning colours stay as they are, used for what acts. `--bg` differs from desktop's in the dark, so `THEME_COLORS` and the theme-color metas must answer for the screen shown. Text is `17px`, in the device's own font first (`-apple-system`), then Inter; names keep Manrope.

#### Motion

Springs, as a CSS `linear()` curve in one token. Sheets `520ms`, the drawer `500ms`, pushed pages `460ms`, menus and small parts `400ms` or so. This goes past the `200ms` and `450ms` limits above, on a phone only: the curve covers most of the way in the first third, and everything that moves can be caught by a finger. `prefers-reduced-motion` turns it all off; `prefers-reduced-transparency` makes glass solid.

A blur on a small element fades near its edges in Chrome. The CSS minifier also dropped the unprefixed `backdrop-filter` in the mockup's build when both spellings were written: check the built file.

#### Modern: places (MIPI-169)

Chats and bots are never in one list.

- **Chat** holds MiPi and side chats.
- **Bots** holds every bot, MiPi included, with one live line each, the most pressing first: what it asks, paused, working, its next reminder, its purpose. A red count shows on Bots while any waits for a yes. A bot's chat and its cobots' chats belong to Bots.
- **Workbench** shows with `activity`, as today.

#### Modern: look

Pure `#ffffff` or `#000000` pages on a phone, neutral greys, no tint; filled controls are `--ink` on `--bg`. Only bot marks carry colour, flat instead of shaded. The model shows as plain text. An empty chat is a greeting by time of day and "What should we work on?", with no mark.

#### Modern on a phone

- **Tabs** under the message box: Chat, Bots, Workbench. The open one is filled, in a pill. They tuck away while the box is open.
- **Message box:** the placeholder is centred until it opens.
- **Menu:** the page blurs and the menu lies over it: MiPi, Bots and Workbench as large links, then side chats. New chat bottom left; Search and Settings share a capsule bottom right.
- **Bots** is a list; a bot opens its page, which swipes back. "Message <bot>" at its bottom opens the chat, and Back from that chat returns to the page.
- **Top right in Chat:** New side chat and settings in one capsule. In a bot's chat: its settings.

#### Modern on a PC (waits for the owner's review)

- **Left, `268px`:** MiPi, Bots, Workbench, then one list that follows the place: side chats, or bots with their cobots. Hide, Search and New on top, Settings at the bottom.
- **Middle:** the conversation, in the `45rem` column. In an empty chat the message box sits mid-page under its question.
- **Right, `344px`:** the open bot's controls beside its chat, shown and hidden from a button in the header. From `68rem`; below that they lie over the chat and start hidden. Approvals show in the chat only.
- Hold alerts keep their place in the sidebar. The mockup leaves them out.
- The model list hangs from its pill; other sheets are centred windows. No tabs, swipes or held-message menu.

Its greys as drawn, to settle with the review. In the dark, `--bg` differs from the phone's and from MiPi's, so `THEME_COLORS` and the theme-color metas follow design, theme and screen together.

| Token (PC)            | Light                 | Dark                  |
| --------------------- | --------------------- | --------------------- |
| `--side` / `--bg`     | `#f7f7f8` / `#ffffff` | `#0c0c0d` / `#141415` |
| `--soft` / `--bubble` | `#f0f0f1` / `#f0f0f2` | `#242426` / `#28282b` |
| `--box` (message box) | `#f4f4f5`             | `#212123`             |
| `--group` / `--sheet` | `#f4f4f5` / `#ffffff` | `#1e1e20` / `#1b1b1d` |

#### Modern: a bot's page

| Section                                                    | Needs                                                |
| ---------------------------------------------------------- | ---------------------------------------------------- |
| Approve or deny, Stop, cobots, all of today's bot settings | Nothing new: `approvals`, `run.control` and the rest |
| Computers switch                                           | Nothing new: `bot.toolGroups`                        |
| Reminders                                                  | MIPI-170                                             |
| Pause one bot                                              | MIPI-171                                             |
| Plugs and web search                                       | MIPI-172                                             |
| Browser                                                    | MIPI-158                                             |
| Rules                                                      | MIPI-156 (a brainstorm)                              |

Each section shows only once its feature exists and is advertised. The mockup's values for the last five are made up and must never ship.

#### Choosing the design

Settings → Appearance: a small drawing of each design; a tap switches at once. Kept per device through `Platform.storage` (the pure part in `src/client/session/`, as the theme has), set as `data-style` on `<html>` before the first paint. Unknown or unset is MiPi. It is called **design** on screen: "look" already means a bot's icon. Light, Dark and System stay a separate choice.

Open before MIPI-169 is built: whether the Bots list and page go in the URL and Back history; where the Activity panel goes beside a bot's controls on a PC; the picker in the PC's Settings.

### Baseline `D · Spaces` reference (`src/client/styles.css` before MIPI-129)

Kept for diffing MIPI-129 against the existing tokens:

| Token                       | Baseline Light        | Baseline Dark         |
| --------------------------- | --------------------- | --------------------- |
| `--backdrop`                | `#ececf1`             | `#0b0a0f`             |
| `--surface`                 | `#fafafc`             | `#16151b`             |
| `--card`                    | `#ffffff`             | `#222129`             |
| `--ink`                     | `#17161c`             | `#f2f1f6`             |
| `--muted`                   | `#5f5d69`             | `#a9a7b4`             |
| `--line`                    | `#e4e3ea`             | `#2f2e38`             |
| `--soft` / `--soft-strong`  | `#f1f0f5` / `#e2e1ea` | `#2a2932` / `#35343f` |
| `--accent` / `--accent-ink` | `#3f35c9` / `#ffffff` | `#5b50e8` / `#ffffff` |
| `--link`                    | `#3f35c9`             | `#a9a2ff`             |
| `--pill` / `--pill-ink`     | `#17161c` / `#ffffff` | `#f2f1f6` / `#17161c` |
| `--danger`                  | `#b4261f`             | `#ff8a80`             |

## Locked decisions

Decisions 1–9 were approved on MIPI-128; 10–12 on MIPI-130 (9 December 2026); 13–16 on MIPI-168 and MIPI-169 (19 December 2026):

| #   | Issue    | Decision                                       | Locked choice                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | -------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | MIPI-71  | Capability id in `CORE_CAPABILITIES`           | `run.control` (covers both `conversation.stop` and `steer`).                                                                                                                                                                                                                                                                                                                                                                                    |
| 2   | MIPI-71  | `Enter` while busy & **Send now**              | `Enter` queues as `followUp`. Offer **Send now** only on owner web queued rows (and enforce web-owner origin in core). **Send now** withdraws the queued message and admits its text **without its stamp** as a `steer` under a new request id, in one commit (ledger L18). If a run already took it, nothing is sent. Replaced in the web app by Just Send (MIPI-157).                                                                         |
| 3   | MIPI-71  | Multi-door Stop & Archive in core              | Web UI first; rules live in core. Telegram, relay, reminder, and bot inputs use `onAbort: "keep"`. Contract tests verify that (a) Stop restarts the queue when kept inputs remain (ledger L19), and (b) archiving withdraws kept inputs.                                                                                                                                                                                                        |
| 4   | MIPI-129 | Scope of composer model & thinking pickers     | Edit the **open conversation** via the existing `conversation.configure` command (disabled when archived); thinking stays gated behind `models.configure`; workspace defaults stay in Settings -> Models & Providers.                                                                                                                                                                                                                           |
| 5   | MIPI-133 | App icon badge count formula                   | Count **distinct conversations** in the union of `unreadIds` and pending approvals' `conversationId`s (1 per chat even if both apply), skipping archived branches. Do not count from `unreadByBot` / `approvalsByBot`, which also add parent bots and would double-count. As built: a subagent's conversation counts only for an approval (every history search leaves one unread), and the open chat is read only while the window is visible. |
| 6   | MIPI-131 | Archived chats in `Ctrl/Cmd+K` & touch trigger | Hide archived by default (opt-in toggle/section). On touch devices, put Search in the **drawer only** (the phone header already holds menu, name, and Workbench).                                                                                                                                                                                                                                                                               |
| 7   | MIPI-132 | Owner search scope & trigger                   | Active owner conversations by default + an "Include archived" toggle (backed by a new scope in `src/agent/visibility.ts`). Run **on submit only** (never while typing), via a `"Search messages for …"` row in `Ctrl/Cmd+K` (since `Enter` already opens the top match), with a hard match cap. Include turns that called `search_history` in owner search (only model `search_history` skips them to prevent self-citation).                   |
| 8   | MIPI-134 | Web Push notification payload privacy          | Redacted by default (`"New reply from <BotName>"`), optional preview setting later.                                                                                                                                                                                                                                                                                                                                                             |
| 9   | MIPI-129 | Where per-bot drafts live                      | **In memory** in `src/client/session/` (`drafts.ts`), never `Platform.storage` / `localStorage` (a draft can contain a pasted key or password). Drafts survive switching bots, not a page reload.                                                                                                                                                                                                                                               |
| 10  | MIPI-130 | Look and feel of Settings, Workbench and forms | Follow the Claude app's own Settings: soft filled groups with no outline, one-line rows with the value on the right, editing on its own page (Save, or ✓ on a phone, disabled until something changes), destructive actions as a red row at the bottom, and real motion (sheet up, push in, under `450ms`). No outlined boxes or web-style forms.                                                                                               |
| 11  | MIPI-130 | Where the theme switch lives                   | Settings → General (Appearance) on desktop; a Theme row on the phone's Settings root. Kept per device in `Platform.storage`, default `system`.                                                                                                                                                                                                                                                                                                  |
| 12  | MIPI-130 | Settings sections                              | General (new, first and default), Models & Providers, Vault, Usage, Diagnostics, Archived (moves last). Add actions are rows at the end of their group, not header buttons. Delete provider moves into the provider's page.                                                                                                                                                                                                                     |
| 13  | MIPI-168 | Native phone look                              | Approved from the mockup. Phone only, below `44rem`; desktop unchanged. Springs past the earlier motion limits.                                                                                                                                                                                                                                                                                                                                 |
| 14  | MIPI-168 | Model and thinking on a phone                  | One pill and one sheet, replacing the two pickers under the message box. Saves on each pick.                                                                                                                                                                                                                                                                                                                                                    |
| 15  | MIPI-169 | Two designs, not themes                        | MiPi and Modern differ in layout. No tints, wallpapers or colour themes.                                                                                                                                                                                                                                                                                                                                                                        |
| 16  | MIPI-169 | Chats and bots                                 | Separate places in Modern, never one mixed list.                                                                                                                                                                                                                                                                                                                                                                                                |
