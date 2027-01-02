# Architecture

How a message travels through MiPi, and where to look when something breaks. The tiers, connectors and extension contract are in [Development](development.md); this page follows the paths a request takes through them.

The architecture map is generated from the code by `pnpm arch:map`. It shows this page beside the module graph, the inventory of doors, extensions, tools and routes, and the Pi Durable ledger. Keep this page to what the code can't say: the order things happen in and why.

## The shape in one paragraph

Every request reaches the Worker (`src/worker/index.ts`), which authenticates it and hands it to the owner's one Durable Object (`MipiAgent`, `src/agent/agent-do.ts`). The Durable Object is the composition root. It opens Pi Durable through the harness (`src/agent/harness.ts`) with core, the doors' registrations and the extensions (`src/agent/composition.ts`). A door admits input into a conversation. Pi Durable runs the turn against the model through the model seam (`src/agent/pi/models.ts`). Core's answer settlement (`src/agent/answers.ts`) turns the settled input into messages, and delivery (`src/agent/delivery.ts`) hands them to the door that owns the destination.

## Flows

### A message from the web app

1. The client asks `POST /api/sessions` for the owner's session, then opens a WebSocket on `/api/sessions/:id`. A chat can name the sign-in session it belongs to (`src/agent/chat-sessions.ts`, set by the Worker alone): the agent then checks it with every command and before updates go out. No build names one yet.
2. The Worker checks Cloudflare Access (or the spike token before Access) and the same-origin rule, then forwards the upgrade to the Durable Object.
3. `agent-do.ts` validates each frame against the wire contract (`src/protocol.ts`) and dispatches the command in `#handleCommand`.
4. `prompt.submit` checks for a retry of the same request id, an archived conversation and the pause. It arms the alarm, stamps the text with the sender and local time (`src/agent/stamp.ts`), and submits it with request id `web:<id>`, queued behind a running turn, or as a steer that joins it (`mode`). It goes in step with a Stop of the same conversation (`src/agent/run-control.ts`).
5. Pi Durable runs the turn. Its operations stream back to every open socket as `conversation.ops`, and the web door's destination is the transcript itself, so nothing is pushed elsewhere.

### A message from Telegram

1. Telegram calls `POST /api/telegram`. The Worker checks the webhook secret (`src/worker/telegram.ts`) and parses the update (`src/doors/telegram/update.ts`).
2. `telegramAdmit` in the Durable Object hands it to the door's runtime (`src/doors/telegram/channel.ts`). A receipt per `update_id` makes a replay do nothing. Commands such as `/bot` and `/model` are answered here.
3. A text message is submitted to the chat's bound conversation with request id `tg:<update_id>`, and the chat is recorded as a pending input. The Worker answers 200 only once the update is stored; a 503 makes Telegram retry.
4. When the turn settles, answer settlement reads the door's pending inputs, judges the answer once (`reconcileAnswers` in `src/agent/proactive.ts`) and enqueues the reply in the door's outbox through its delivery adapter, in the same commit.
5. The outbox is drained by a wake source on the alarm, which sends through the Bot API (`src/doors/telegram/bot-api.ts`).

### A message from the relay

1. Another assistant calls `POST /api/relay` with `Authorization: Bearer <RELAY_TOKEN>` (`src/worker/relay.ts`).
2. `relayAdmit` submits the text to the `relay:pidu` conversation with request id `relay:<key>` (`src/doors/relay/relay.ts`), and waits a while for the answer. A retry with the same key admits nothing twice.
3. If the answer isn't ready, the caller polls `GET /api/relay/:key` (`relayResult`). The relay registers no delivery adapter: its answer is read back, never pushed.

### A reminder

1. The `schedule` tool (`src/extensions/builtin/reminders/`) stores the reminder and its Pi Durable task.
2. The Durable Object's one alarm (`src/agent/alarm.ts`) is set to the earliest of Pi Durable's next wake, the wake sources and a recovery heartbeat.
3. When the task fires, it asks the gates (`src/agent/gates.ts`): the pause, the spend cap and a provider's limit. The daily run cap is for bot work only (MIPI-213). A held reminder waits; an admitted one submits an automated input (`sched:` request id).
4. The proactive run is checked after each tool round (`RoundBudget`, `src/agent/proactive.ts`: at most 8 rounds, or 20 with bot work in it) and may stay quiet (`NO_SEND`) when there is nothing to say. A failed tool keeps it from being quiet, unless a later round's call did the same thing right (`src/lib/fixed-failures.ts`, MIPI-239). A change it makes through a plug is noted before the request goes out (`src/agent/run-changes.ts`, MIPI-236).
5. Answer settlement delivers the message to the reminder's stored destination: Telegram pushes it, while a web destination keeps it in the transcript. What the run changed is told in a line of MiPi's own, whatever the bot answered and also after a Stop or a restart; the web chat reads it from an entry with no model content. What another bot changed for the reminder goes back with that bot's answer and is told by the chat that asked, or at once when no answer gets there (MIPI-246, `src/agent/run-changes.ts`).

### The memory pass

The `memory` extension registers a wake source that runs a background pass over the owner's conversations (`src/agent/visibility.ts`). It calls the model through side calls (`src/agent/side-calls.ts`), skips runs that read untrusted content (`src/agent/untrusted.ts`), and is held by the same gates as a reminder.

### Startup and upgrades

1. The Durable Object starts in `#start` (`agent-do.ts`). Before Pi Durable opens storage, the startup guard (`src/agent/guard.ts`) refuses data written by a newer build, with a message that names both builds.
2. `composeMipi` (`src/agent/composition.ts`) builds the agent: core, the built-in and optional extensions, the doors and the profile table. A duplicate tool, door or provider piece refuses to compose.
3. Each wake source starts, the alarm is set, and the doors' runtimes are wired.
4. Deploys back up first (`scripts/deploy.ts`, the admin export in `src/worker/admin.ts`); restore and rollback go through the same admin routes.

## Where to look when something breaks

| Symptom                                  | Look first                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| A request is refused before the agent    | `src/worker/auth.ts`, `src/worker/access.ts`, and the `auth.refused` diagnostic                               |
| The web app connects but nothing answers | `#handleCommand` in `agent-do.ts`, the gates (`src/agent/gates.ts`), the Diagnostics panel                    |
| Telegram gets no reply                   | `src/doors/telegram/channel.ts` (admission), `src/agent/answers.ts` (settlement), the outbox and `bot-api.ts` |
| A reminder didn't fire or stayed quiet   | `src/agent/alarm.ts`, `src/agent/gates.ts`, `src/agent/proactive.ts` (`NO_SEND`, round budget, daily cap)     |
| A model or provider fails                | `src/agent/pi/models.ts`, `src/agent/provider-config.ts`, the provider's optional extension                   |
| A tool is missing from a conversation    | `src/extensions/profiles.ts` (opt-in per profile), then the extension's registration and the selection        |
| The agent refuses to open after a deploy | `src/agent/guard.ts`, the version and storage schema in `/api/health`, the fixture databases                  |
| Something breaks after a Pi Durable bump | `test/contract.test.ts`, `src/agent/pi/`, and the open ledger entries on the map                              |
| A vault secret isn't used                | `src/agent/vault.ts`, `src/agent/vault-policy.ts`, the secret's audit, `src/agent/outbound.ts`                |

## Rules the map makes visible

- Arrows on the module map go from the importer to what it imports. An arrow from core to a door or an extension, or between two extensions, is a bug: lint and `scripts/check-boundaries.ts` refuse it.
- Only the composition root (`agent-do.ts`, `composition.ts`) imports the door and extension lists.
- Only `src/agent/pi/` imports `@earendil-works/*`. Every file that does shows as an edge to Pi Durable on the map.
