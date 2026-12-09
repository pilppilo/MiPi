# Web UI Redesign Spec (MIPI-128)

Engineering, boundary, and behavioural specification for replacing MiPi's `D · Spaces` web shell (MIPI-35) with the calmer, professional app layout approved in **MIPI-128**.

- **Reference design:** [MiPi web UI redesign](https://claude.ai/artifact/713ZJSkQph9kE8Ami9xYTY) (artifact source `1796779742-c1bb`, `"Try it"` artboard for chat/sidebar; MIPI-130 screens still to be drawn).
- **Why this file exists:** coding agents run in headless VMs and cannot open `claude.ai` artifacts. Every architectural rule, interaction contract, locked decision, and visual token needed to implement MIPI-128 through MIPI-134 lives here before code starts.

## Scope and implementation order

Land in this order so core contracts, extensions, the DOM-free session core, and React views stay separated:

| Order | Issue(s)                                                              | Layer(s)                                                                                                  | Summary                                                                                                                                                                                                                                       |
| ----- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | **Spec prep** + **MIPI-32 (extension part)**                          | `docs/`, `src/extensions/builtin/{memory,reminders}`                                                      | Repo-local redesign spec (`docs/web-redesign.md`); land `memory` prompt/tool wording and `reminders` result wording in their own extension-only PR.                                                                                           |
| 1     | **MIPI-71 (Part A)**                                                  | `src/agent/`, `src/protocol.ts`, `src/client/session/`                                                    | Lock `conversation.stop`, `prompt.submit` `mode`, `run.control` capability, queued-input origin metadata, multi-door `onAbort: "keep"` / withdrawal rules, and `SessionClient` support before building the new composer.                      |
| 2     | **MIPI-129** + **MIPI-108** + **MIPI-32 (UI)** + **MIPI-71 (Part B)** | `src/client/session/`, `src/client/`                                                                      | Chat screen and flat sidebar, in-memory per-bot drafts and optimistic send in `SessionClient`, `ChatSession.tsx` split, generic quiet tool rows, desktop/touch Enter rules, and composer Stop/Steer controls.                                 |
| 3     | **MIPI-133**                                                          | `src/client/session/platform.ts`, `src/client/platform/web.ts`, `public/manifest.webmanifest`, header CSS | Unread badge (`setBadge`), window title (`setTitle`), and `window-controls-overlay` title bar while MIPI-129's slim header is fresh.                                                                                                          |
| 4     | **MIPI-131**                                                          | `src/client/session/`, `src/client/`                                                                      | `Ctrl/Cmd+K` quick switcher over bots and side chats with pure ranking in `src/client/session/` and an extensible section/provider list.                                                                                                      |
| 5     | **MIPI-130** + **MIPI-71 (Workbench Stop)**                           | `src/client/`, `Platform.storage`                                                                         | Restyle Settings, Workbench, and forms (once drawn), add light/dark/system switch, preserve all capability gates, and add Stop to running Workbench tasks.                                                                                    |
| 6     | **MIPI-132**                                                          | `src/agent/`, `src/extensions/builtin/history-search/`, `src/protocol.ts`, `src/client/`                  | Extract pure read-only entry scanner into core, keep `history-search` extension as a thin model/subagent wrapper, add archived visibility scope and jump-to-entry loading, and plug submit-only search into `Ctrl/Cmd+K` behind a capability. |
| 7     | **MIPI-134**                                                          | `src/agent/delivery.ts`, `src/doors/`, `public/sw.js`, Worker secrets, DB fixture                         | Multi-door `Delivery.tellOwner` fan-out, VAPID secrets, SSRF-checked subscription storage (`pnpm fixture:capture`), `WakeSource` outbox, and `sw.js` push listeners with no fetch/cache handler.                                              |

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
| Bot Look editor                                           | `bot.marks`                                                         | `LookEditor.tsx`, `ChatSession.tsx`                                |
| Stop & Steer controls (MIPI-71)                           | `run.control`                                                       | `Composer.tsx`, `Workbench.tsx`, `SessionClient`                   |
| Past message search (MIPI-132)                            | `history.search` _(proposed)_                                       | `Ctrl/Cmd+K` palette, `SessionClient`                              |
| Web Push toggle (MIPI-134)                                | `web.push` _(proposed; advertised only when VAPID secrets are set)_ | Settings, `SessionClient`                                          |

**Hold alerts (not behind a capability):** pause and cap alerts from `session.snapshot`'s `holds` (MIPI-82, MIPI-126) render in the sidebar on wide screens and above the chat on a phone. The redesigned shell must keep both placements.

5. **No extension tool names hardcoded in chat rendering.** Quiet tool-row folding in `src/client/Transcript.tsx` uses tool metadata (`names.ts` / `options.list` labels, status, and generic summary fields), never `if (call.name === "schedule")` branches.
6. **CSP-safe fonts and assets.** `public/_headers` blocks external font hosts and `data:` fonts (`default-src 'self'`). Bundle Inter with `@fontsource-variable/inter` (matching `@fontsource-variable/manrope`); `vite.config.ts` keeps `.woff2` files un-inlined (MIPI-127, checked by `scripts/check-spa-csp.ts`).
7. **Service worker invariant (`public/sw.js`).** Never add a `fetch` handler or shell cache as part of MIPI-128..134; Cloudflare Access expiry must always hit the network.

## Behavioural and interaction contract

### Pass/fail rules (every screen)

- **Immediate send lifecycle:** submitting a message renders it in the transcript immediately (optimistic entry in `SessionClient` reconciled once the committed `UserEntry` arrives), shows a `Thinking` state while waiting for tokens/tools, then streams the reply. Stop works while active.
- **Running-composer controls:** when a reply is running and the composer is empty, show **Stop**. When the composer has text while a reply is running, show both **Stop** and **Send** (on touch keyboards Enter inserts a newline, so a visible Send button is required to queue a follow-up).
- **Locked shell, single scroll container:** header and composer stay fixed; only the transcript scrolls. Scroll stays pinned within `48px` of the bottom; scrolling up disables auto-scroll pinning and is never overridden by incoming tokens or layout shifts.
- **Per-bot isolation:** each conversation keeps its own **in-memory** draft in `src/client/session/` (Decision 9: survives switching bots, clears on page reload, never written to `Platform.storage`) and continues running in the background when you switch away. Switching to MiPi via Diagnostics "Ask MiPi" populates MiPi's in-memory draft without clobbering other bots' drafts.
- **Quiet message chrome:** copy and fork actions always show on the last reply, and stay quiet until hover or focus-within on older replies. Tool rows fold into a single quiet line by default; enabling **Show system entries** reveals full `ToolRequest` / `ToolExecution` cards and message stamps.
- **Errors shown once:** connection, command, and run failures render clearly in one place without duplicate banners or raw stack traces.
- **Motion and selection:** panels, drawers, and menus transition in under `200ms` (`180ms` for sidebar and panels) and turn off completely under `prefers-reduced-motion: reduce`. App chrome (sidebar, header, buttons, badges, toolbars) sets `user-select: none`; transcript prose, code blocks, and inputs remain selectable.

### Keyboard and `Esc` handling

| Shortcut                   | Context                              | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Enter`                    | Desktop composer (not IME composing) | Sends message (MIPI-108). While a run is active, queues as `followUp`.                                                                                                                                                                                                                                                                                                                                                                                      |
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
  - `session-state.ts` / `session-client.ts`: optimistic pending user message reconciliation, `stopConversation()`, `submitPrompt(..., { mode })`, web-only queued-input **Send now** steering, withdrawn-input restoration into the stopped conversation's in-memory draft (which may not be the open one, and keeps any text already typed there), and distinct-conversation unread/approval totals for `Platform.setBadge` / `Platform.setTitle`.
  - `switcher.ts` (MIPI-131): pure filtering and ranking over bots, side chats, and pluggable search providers.
  - `platform.ts` (MIPI-133): add optional `setBadge?(count: number): void` and `setTitle?(title: string): void`.
- `src/client/` (React views):
  - `ChatSession.tsx`: thin shell coordinator (routing, topmost-layer `Esc` stack + `Ctrl/Cmd+K`, capability wiring, hold-alert placement).
  - `Sidebar.tsx`: flat desktop sidebar + narrow-screen drawer, bot list, side chats, unread/activity/approval indicators, desktop hold alerts, touch Search trigger (drawer only, MIPI-131), and Settings entry in the sidebar footer.
  - `ChatHeader.tsx`: slim header (bot mark/name, space switch when `activity` is advertised, status/controls, `env(titlebar-area-*)` ready for MIPI-133).
  - `Composer.tsx`: narrow-column composer, desktop/touch Enter handler, open-conversation model picker and `models.configure`-gated thinking picker, Stop (when empty and running) and Stop + Send (when non-empty and running), and queued-message rows with web-only **Send now**.
  - `Transcript.tsx`: narrow reading column, phone hold alerts above chat, optimistic message row, `Thinking` indicator, quiet copy/fork actions (always visible on the last reply), generic folded tool rows.
  - `ConversationDetails.tsx` (the bot panel's model, thinking, toolkit and context options), `NewBotForm.tsx` and `HoldAlerts.tsx` (drawn by both the sidebar and the chat header): split out with the views above.
  - `QuickSwitcher.tsx` (MIPI-131): `Ctrl/Cmd+K` dialog consuming pluggable sections (Bots & Chats first; submit-only `"Search messages for …"` row in MIPI-132).

## Cross-layer contracts for follow-on issues

### MIPI-71 — Stop and Steer (Part A before MIPI-129)

- **Protocol (`src/protocol.ts`):**
  - Advertise `run.control` in `CORE_CAPABILITIES`.
  - Add `conversation.stop` and optional `mode?: "followUp" | "steer"` on `prompt.submit`; validate in `parseClientCommand`; refuse on archived conversations.
  - Add `queued.steer` for **Send now**, and `withdrawable` on `queuedInputs`: true for owner web inputs, false for Telegram, reminder, relay, and bot inputs (those submitted with `onAbort: "keep"`). It is a display hint; core checks the real origin.
- **Send now (withdraw and steer in one commit, ledger L18):**
  - Offer **Send now** only on queued inputs sent by the owner from the web door, and enforce the same web-owner check in core.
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

| Token / Role                             | Light                              | Dark                               | Notes                                                                                                                              |
| ---------------------------------------- | ---------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `--side` (flat sidebar)                  | `#f4f4f6`                          | `#161619`                          | Flat sidebar background                                                                                                            |
| `--bg` (page / main surface)             | `#ffffff`                          | `#1d1d21`                          | Also `<meta name="theme-color">` (`#ffffff` / `#1d1d21`) and `manifest.webmanifest` `background_color` / `theme_color` (`#ffffff`) |
| `--ink` (primary text)                   | `#1a1a1f`                          | `#ececf0`                          | Body and headings                                                                                                                  |
| `--muted` (secondary text)               | `#65646e`                          | `#a2a1ab`                          | Labels, metadata, timestamps                                                                                                       |
| `--line` (hairline border)               | `#e6e5ea`                          | `#303036`                          | Dividers, borders                                                                                                                  |
| `--soft` (owner bubble)                  | `#f1f0f4`                          | `#27272c`                          | Owner message bubble; assistant replies have no bubble                                                                             |
| `--sel` (hover / selected row)           | `#e7e6ec`                          | `#2e2e34`                          | Active and hovered sidebar/menu rows                                                                                               |
| `--accent` (focus ring, activity dots)   | `#4a41c4`                          | `#8078ee`                          | Focus outlines and activity indicators                                                                                             |
| `--accent-fill` (primary action buttons) | `#4a41c4`                          | `#5b50e8`                          | **Correction 1:** white on `#8078ee` is 3.6:1; `#5b50e8` gives 5.6:1 in dark for Send, Stop, and Allow (`#ffffff` ink)             |
| `--link`                                 | `#4a41c4` (hover `#332b9e`)        | `#a9a2ff`                          | **Correction 2:** `#4a41c4` on `#1d1d21` is 2.3:1; keep baseline `#a9a2ff` in dark                                                 |
| `--warn` (approval card surface)         | `#fdf6e7`                          | `#2b261a`                          | Approval cards                                                                                                                     |
| `--warnline` (approval card border)      | `#ead9ac`                          | `#514526`                          | Approval card hairline                                                                                                             |
| `--danger` (kept from baseline)          | `#b4261f`                          | `#ff8a80`                          | Not defined in artifact; retain baseline                                                                                           |
| Connected dot                            | `#1a9a55`                          | `#1a9a55`                          | Same in light and dark                                                                                                             |
| Bot marks                                | Existing `marks.tsx` / `bot.marks` | Existing `marks.tsx` / `bot.marks` | Artifact's `#4a41c4`, `#0f766e`, `#9a3412` are sample placeholders only                                                            |

### Typography

- **Body (`--font`):** `"Inter Variable"`, bundled via `@fontsource-variable/inter` (**Correction 3:** Google Fonts is blocked by CSP `default-src 'self'`), weight `400`, `15px / 1.6` (phone `15px / 1.55`); emphasis `500` and `600`.
- **Names (`--font-names`):** `"Manrope Variable"` (`@fontsource-variable/manrope`): wordmark `700` `18px`; header name `600` `15px` (phone `16px`); empty state `600` `22px`; bot marks `700` `11px`.
- **Monospace (`--mono`, kept from baseline):** `ui-monospace, "SF Mono", Menlo, Consolas, monospace`.
- **UI scale:** `13px` for header status, tool rows, and composer pickers; `12px` for section labels, `Draft` tag, connection status, and shortcut hints.
- **Touch inputs (Correction 5):** `16px` text in composer and palette inputs on touch devices so iOS does not zoom on focus.

### Layout geometry

- **Wide / narrow breakpoint (kept from baseline `WIDE_LAYOUT`):** `44rem`.
- **Sidebar:** `248px` wide, `12px` padding, collapses to `0`. Rows `34px` high (bot rows `36px` in prototype), `10px` side padding, `10px` gap. Bot mark `22px`, app mark `26px`, both `6px` radius. **Correction 6:** keep **Settings** in the sidebar footer (where Desktop artboard puts it); the theme switch goes inside Settings in MIPI-130.
- **Header:** `52px` high (`56px` on phone). Activity panel `260px` wide.
- **Reading column & composer:** `max-width: 720px`, `24px` side gutters (`16px` on phone). Gap between turns `20px` (`16px` on phone), within a turn `10px`.
- **Messages:** owner bubble max `80%` wide, `10px 16px` padding; assistant replies have no bubble.
- **Composer & controls:** composer padding `12px 12px 10px 16px`, max textarea height `10rem` (kept from baseline). Send/Stop `34px`. Picker buttons min `32px` high. Approval buttons `36px`. Message actions `28px`. Tool row min `28px`. **Correction 5:** `44px` (`--touch`) tap targets on touch/coarse-pointer devices.
- **`Ctrl/Cmd+K` palette:** `460px` wide (`max-width: calc(100% - 32px)`), `110px` from top, `8px` padding, backdrop `rgb(0 0 0 / 30%)`.
- **Icons:** `24` grid, stroke `1.7`, round caps and joins; `16px` in sidebar, `18px` in header, `20px` on phone.

### Radii and shadows

- **Radii:** `6px` marks; `8px` buttons, rows, tool detail; `9px` Send/Stop; `10px` picker menu; `12px` approval card; `14px` palette; `16px` composer and owner bubble.
- **Shadows:** composer `0 4px 16px rgb(0 0 0 / 6%)`; picker menu `0 10px 30px rgb(0 0 0 / 18%)`; palette `0 20px 60px rgb(0 0 0 / 30%)`.

### Motion

- Hover and message actions: `120ms`.
- Press feedback: `80ms`, `scale(0.97)`.
- Menus and palette: `140ms ease-out` from `scale(0.98)`.
- New message entry: `180ms ease-out`, translate up `6px`.
- Sidebar and panels: **`180ms ease`** (**Correction 4:** tightened from `200ms` to meet the under-`200ms` pass/fail rule).
- Activity dot: pulses every `1s` to `25%` opacity.
- `prefers-reduced-motion: reduce`: disables all transitions and animations.

### Built without a drawing (MIPI-129)

- **Queue:** rows inside the composer, above the text: the message, then **Send now** (the owner's web messages while a reply runs), "Joining the reply" (a steer) or "Queued".
- **Reply running, with text typed:** Send is filled and Stop beside it is grey.
- **Archived:** a strip under the header with Restore; the composer is off. **Offline:** the header says "Connecting", typing works and Send is off. **Errors:** one dismissible note over whichever screen is open. A Stop shows as a quiet "Stopped".
- **Side chats:** one list under the bots, each naming its bot unless that is MiPi. Conversations a bot's own tools made sit under a folded **Helpers** row. **New side chat** asks for a name and goes under the open bot.
- **Pickers:** native selects, so phones and screen readers get their own menus.
- **Fork** stays off on the web until a fork is a side chat (COD-200): today it would open a chat the sidebar can't list.
- **`Esc`** is left to the field in any input, select or text area but the composer, so it never drops a half-filled form.

### Not drawn in the artifact (design before implementation)

- **MIPI-130 screens (draw before coding step 5):**
  - Settings shell & section navigation (`Archived`, `Models & Providers`, `Vault`, `Usage`, `Diagnostics`) plus the `system | light | dark` theme switch.
  - Workbench (`Waiting on you`, `Running now` with Stop control, `Waiting`, `Other bots`).
  - Forms and cards (Add/Edit Secret, Vault Login, Bitwarden Connect, Models/Providers, Usage, Look Editor, Approval Card).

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

All 9 decisions approved on MIPI-128:

| #   | Issue    | Decision                                       | Locked choice                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | -------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | MIPI-71  | Capability id in `CORE_CAPABILITIES`           | `run.control` (covers both `conversation.stop` and `steer`).                                                                                                                                                                                                                                                                                                                                                                                    |
| 2   | MIPI-71  | `Enter` while busy & **Send now**              | `Enter` queues as `followUp`. Offer **Send now** only on owner web queued rows (and enforce web-owner origin in core). **Send now** withdraws the queued message and admits its text **without its stamp** as a `steer` under a new request id, in one commit (ledger L18). If a run already took it, nothing is sent.                                                                                                                          |
| 3   | MIPI-71  | Multi-door Stop & Archive in core              | Web UI first; rules live in core. Telegram, relay, reminder, and bot inputs use `onAbort: "keep"`. Contract tests verify that (a) Stop restarts the queue when kept inputs remain (ledger L19), and (b) archiving withdraws kept inputs.                                                                                                                                                                                                        |
| 4   | MIPI-129 | Scope of composer model & thinking pickers     | Edit the **open conversation** via the existing `conversation.configure` command (disabled when archived); thinking stays gated behind `models.configure`; workspace defaults stay in Settings -> Models & Providers.                                                                                                                                                                                                                           |
| 5   | MIPI-133 | App icon badge count formula                   | Count **distinct conversations** in the union of `unreadIds` and pending approvals' `conversationId`s (1 per chat even if both apply), skipping archived branches. Do not count from `unreadByBot` / `approvalsByBot`, which also add parent bots and would double-count. As built: a subagent's conversation counts only for an approval (every history search leaves one unread), and the open chat is read only while the window is visible. |
| 6   | MIPI-131 | Archived chats in `Ctrl/Cmd+K` & touch trigger | Hide archived by default (opt-in toggle/section). On touch devices, put Search in the **drawer only** (the phone header already holds menu, name, and Workbench).                                                                                                                                                                                                                                                                               |
| 7   | MIPI-132 | Owner search scope & trigger                   | Active owner conversations by default + an "Include archived" toggle (backed by a new scope in `src/agent/visibility.ts`). Run **on submit only** (never while typing), via a `"Search messages for …"` row in `Ctrl/Cmd+K` (since `Enter` already opens the top match), with a hard match cap. Include turns that called `search_history` in owner search (only model `search_history` skips them to prevent self-citation).                   |
| 8   | MIPI-134 | Web Push notification payload privacy          | Redacted by default (`"New reply from <BotName>"`), optional preview setting later.                                                                                                                                                                                                                                                                                                                                                             |
| 9   | MIPI-129 | Where per-bot drafts live                      | **In memory** in `src/client/session/` (`drafts.ts`), never `Platform.storage` / `localStorage` (a draft can contain a pasted key or password). Drafts survive switching bots, not a page reload.                                                                                                                                                                                                                                               |
