# Pi Durable ledger

Every place MiPi departs from, works around, or depends on the inside of Pi Durable (and pi-ai), and what upstream is doing about it. Read this on every `pnpm upgrade:pi`: the script prints the open entries after Pi Durable's changelog.

**Kinds**

- **workaround**: Pi Durable or pi-ai lacks something or gets it wrong for MiPi, and MiPi patches around it. Remove the code once upstream fixes it.
- **internals**: MiPi reads something Pi Durable does not export as API (a table, a record field). Recheck on every upgrade.
- **choice**: MiPi deliberately does something differently from Pi Durable's default or sample. It stays unless upstream makes it pointless.
- **watch**: upstream work MiPi is waiting on. There may be no MiPi code yet.

**Fields**: Kind, Since, Upstream, MiPi, and Remove when (or Revisit when). Optional: **Upstream link**, one or more https links to the Pi Durable or pi-ai issue, PR, commit or release the entry waits on, separated by spaces. Add one as soon as it exists: a link is what a watcher can follow, and `pnpm ledger` shows "none yet" until then.

**Rules**

- Code that belongs to an entry carries a `pi-ledger L<n>` comment, so `grep -rn "pi-ledger L3"` finds all of it. `pnpm check` fails if a comment names a missing entry, or if a workaround, internals or choice entry has no comment.
- A changeset that adds, changes or removes an entry says so in its **Pi Durable** note, for example "Ledger: L1 removed, pi-ai 1.7 reads Worker bindings".
- Removed entries move to **Closed** at the end with the version that closed them. Ids are never reused.

## Open

### L1 · Model keys come from Worker bindings

- **Kind:** workaround
- **Since:** 0.1.0-alpha.2
- **Upstream:** pi-ai 1.6.0 reads API keys through `globalThis.process.env`, which a Worker has only with `nodejs_compat`.
- **MiPi:** `createGoModels` passes `createModels` an `authContext` that reads the Worker's own bindings, and says no files exist. Provider auth checks the Vault before falling back to those bindings.
- **Remove when:** pi-ai resolves keys in a Worker without `nodejs_compat`, or takes an env object by default.

### L2 · Startup guard reads Pi Durable's tables

- **Kind:** internals
- **Since:** 0.1.0-alpha.3
- **Upstream:** Pi Durable refuses a newer storage schema when it opens, but a task written by a newer version only fails when it next runs. There is no API to read stored versions before opening.
- **MiPi:** reads `durable_schema.version` and uses `json_extract` on `tasks.record` for each task's `kind` and `version`. The separate `tasks.kind` column is JSON-encoded in schemas 1–2 and plain text in schema 3 (Pi Durable 1.8.0, [#12682](https://github.com/earendil-works/pi/pull/12682)). Reading the record works across all three schemas before the harness opens. `test/contract.test.ts` checks the names against a real harness.
- **Remove when:** Pi Durable exports a way to read stored schema and task versions before opening, or refuses newer tasks on open.

### L3 · No clock section; each message carries its time

- **Kind:** choice
- **Since:** 0.1.0-alpha.5
- **Upstream:** the sample this repo was seeded from re-renders a "Current time" section every minute. Each change becomes a new system entry, and Pi Durable's README warns that this defeats prompt caching.
- **MiPi:** the system prompt is static. `stampInput` puts `[speaker · local time]` on every incoming message, including scheduled deliveries. Measured on staging: 1,920 of 4,683 tokens cached (44%) on the second turn.
- **Revisit when:** Pi Durable adds a cache-safe way to give the model the time.

### L4 · Bigger compaction summary reserve

- **Kind:** workaround
- **Since:** 0.1.0-alpha.1
- **Upstream:** up to Pi Durable 1.11.0 a summary, thinking included, was capped at 80% of `reserveTokens`: 13,107 tokens at the default of 16,384. A long-lived conversation's summary grows past that, and then compaction fails on every run. Pi Durable 1.12.0 removed the cap ([#13546](https://github.com/earendil-works/pi/issues/13546)): a summary request sets no `maxTokens`, pi-ai sizes the output from the model's limit and the context, and `reserveTokens` only decides when compaction starts.
- **Upstream link:** https://github.com/earendil-works/pi/issues/13546
- **MiPi:** `summaryReserve` sets a per-model reserve of up to 32,768 tokens (adapted from Pi Pocket). An explicit global reserve replaces those automatic reserves. Pi Durable resolves a harness model override before generic conversation fields, so an explicit conversation reserve is also set for its active model. Changing models moves that override to the new model. Kept unchanged on 1.12.0 (MIPI-251), where it no longer sizes the summary, so that compaction doesn't start later than before in the same change. `test/compaction.test.ts` checks on a real harness that the summary is uncapped, and that explicit reserves win and follow the model.
- **Remove when:** the owner decides, after 1.12.0 has run on staging: close this entry and go back to Pi Durable's default reserve (explicit reserves stay), or make it a **choice** if the larger free space is still wanted.

### L5 · Compaction resets the prompt cache

- **Kind:** watch
- **Since:** 0.1.0-alpha.5
- **Upstream:** after compaction the conversation starts with a new summary, so the cached prefix no longer matches and the next turn is a full cache miss. Pi Durable is working on this (noted 2026-11-22).
- **MiPi:** nothing yet. When it lands, check that the Cached share recovers on the turn after a compaction.

### L7 · Daily caps are checked at admission and after each tool round

- **Kind:** workaround
- **Since:** 0.1.0-alpha.8
- **Upstream:** Pi Durable 1.6.0's `beforeRequest` hook gets a read-only `HookApi`, so nothing can count a model request as it starts. The first hook that can run a task (and write) is `afterTools`, after each tool round.
- **MiPi:** the run cap is for bot work only (MIPI-213). MiPi counts the first round when the work is admitted (`expectProactive`, from `admitBotInput`), and each later round in `RoundBudget`'s `afterTools` task (`proactive.ts`), which ends the run with `terminate` at the cap. A run that also answers a reminder or a wake counts, but the cap never ends it. The same task ends any run at its own limit: 8 rounds, or 20 with bot work in it. Provider retries inside one round don't count. The spend cap and `MIPI_PAUSED` (0.1.0-beta.2, `spend.ts`) are checked at the same two places, for reminders (`reminder-task.ts`) and wakes too, with today's spend measured first, so a run can overshoot the spend cap by the one round in flight. Drop the admission checks and check in `beforeRequest` once a hook there can write or stop the request.

### L8 · No way from an entry to the input that placed it

- **Kind:** watch
- **Since:** 0.1.0-beta.2
- **Upstream:** Pi Durable 1.6.0 links an input one way: its submission record names the entry it was placed as (`submission.entry`), but a `pi.user` entry carries no submission id or request id, and there is no submission scan. So nothing can ask "which input, from which door, wrote this entry?"
- **MiPi:** a message that isn't the owner's carries its sender in its entry's data since MIPI-253 (L29), for the chat and search to show. That is what the sender said of itself at admission, not a link to the input, so nothing decides by it. The memory pass still leaves reminders' deliveries out of what it reads by recognising their text (`passLines`, `parseScheduledInstruction`), where it would rather use their origin (automated, `src/agent/origin.ts`). When upstream exposes the link (a request id on the entry, or a submission scan by conversation), `passLines` uses origin and keeps the text check only for entries whose origin is unknown (COD-211). The untrusted mark (MIPI-119) keeps a tainted bot reply by its request id until it is placed, then reads the entry from its submission (`submissionByRequest`, public API); the link from the entry would let it skip that step.

### L9 · Record provider limits before a failed input settles

- **Kind:** workaround
- **Since:** 0.1.0-beta.3
- **Upstream:** pi-ai 1.6.0 exposes the provider error as text without structured status or reset metadata. Pi Durable awaits `afterResponse`, but the observer has no write or task API and `afterRun` does not execute on failure.
- **MiPi:** the provider extension recognizes its own plan limits. Core's `provider-limits` observer awaits one bound callback that reads usage and commits the provider's record off the Session line.
- **Remove when:** pi-ai exposes structured limit information and a Pi Durable hook on failed responses can write or request a task.

### L10 · Bindings move to MiPi one at a time

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.6.1 reads a document family only by key (`tx.doc(token, key, seed)`): a transaction can't list a family's keys, so core can't find every `app.channel-binding` (`tg:<chat>` for each Telegram chat) to move them in one commit.
- **MiPi:** when MiPi is first made (COD-197), each binding moves to it the first time a door reads it, and is marked `bots`; a marked binding never moves again (`boundConversation`). Same result as moving them all at once, with no read of Pi Durable's tables.
- **MiPi (archive, COD-198):** for the same reason, archiving a bot can't move the bindings that point at it. A binding to an archived bot falls back to MiPi the first time a door reads it, and its key is recorded in `app.bots.released`; restore binds each recorded key back unless it was bound elsewhere since. A door that never read it in between still points at the bot, which is live again.
- **Remove when:** a transaction can list a document family's keys: then `ensureBots` moves every binding in its own commit, archive moves a bot's bindings in its own, and the `bots` marker can go.

### L11 · Archived bots' schedules hold themselves

- **Kind:** workaround
- **Since:** 0.2.0-alpha.2
- **Upstream:** Pi Durable 1.6.1 can pause neither a task nor a conversation's background tasks: a sleeping reminder wakes at its time whatever its conversation's state, and a task's input (its conversation) can't change.
- **MiPi:** every reminder asks core where it runs when it comes due (`routeSchedule`, `src/agent/archive.ts`). An archived bot's repeat skips that time (`skippedArchived`); a one-time reminder parks itself in `app.bots.held` and ends, and restore sends it marked late (`held:<reminderId>`). Nothing polls. A reminder of a chat from before bots (archived when MiPi was made) runs in MiPi instead, with an answer for its transcript going to MiPi's: its task keeps its old conversation, since it can't be moved. The heartbeat counts an archived bot's schedules as a known hold, not overdue.
- **Remove when:** Pi Durable can pause and resume a conversation's tasks: archive pauses them, restore resumes them, and the held list goes.

### L12 · Purpose bots exchange durable follow-ups

- **Kind:** choice
- **Since:** 0.2.0-alpha.3
- **Upstream:** Pi Durable's `22-subagent-background` example submits work to a child conversation and reports back after it settles.
- **Upstream link:** https://github.com/earendil-works/pi/blob/main/packages/durable/README.md#abort-and-subagents
- **MiPi:** purpose bots own their conversations independently of the tool that sends work. Admission stores `bot:<from>:<toolCallId>`, the hop and the proactive expectation together. Answer settlement durably queues a follow-up for the sender, then admits it separately under a stable request id. Bot work has the daily run cap to itself (MIPI-213), and bot-only turns can return `NO_SEND`. A worker's run that ends at its round limit tells the parent as well as the owner. Each new delegation advances the highest hop of the turn, up to three. Returning an answer preserves that hop. A parent's Stop or Redirect of a worker (MIPI-157, `worker-control.ts`) bumps a per-worker, per-parent epoch stamped on each assignment and its reply, so settlement and delivery drop an answer the parent cancelled; its other assignments there move on to the new epoch. A Redirect admits its replacement as ordinary bot work, under the control's request id.
- **Revisit when:** Pi Durable offers durable messaging and answer routing between ownerless conversations.

### L13 · Archived conversations can't be deleted

- **Kind:** watch
- **Since:** 0.2.0-alpha.5
- **Upstream:** Pi Durable 1.6.1 has no way to delete a conversation: no harness or transaction call removes a conversation with its entries, documents and tasks. Archive (COD-198) only hides one and holds its schedules.
- **Upstream link:** https://github.com/earendil-works/pi/issues/11026 https://github.com/earendil-works/pi/pull/12562
- **MiPi:** Settings → Archived (COD-201) opens an archived conversation read-only or restores it, and offers no Delete. No MiPi code depends on this yet.
- **Revisit when:** Pi Durable can delete a conversation and its subtree: then Delete comes to Archived, for archived entries only, confirmed by typing the name, with a backup first.

### L14 · Approval cards read a waiting call from its task's input

- **Kind:** internals
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.6.1's task graph names a sleeping tool task, its conversation, deadline and signal keys, but not the call it runs. A model-issued call's name and arguments are only in its assistant entry, which the task's input (`ToolTaskInput`, read through `harness.getTask`) points to; `getTask` types the input as plain JSON.
- **MiPi:** `describeApproval` (`src/agent/approvals.ts`, COD-173) casts a pending approval's task input to `ToolTaskInput` and reads the call from the assistant entry it names (or from the input, for a nested call), to show the owner what they are asked. The pending list itself comes from the task graph's public fields. `test/contract.test.ts` checks the input's `kind` on a real harness. These are the arguments as the model sent them, before `prepareArguments` and any `beforeTool` rewrite: no MiPi hook rewrites arguments today, so they are what the gate approves. An extension that starts rewriting them must also have the gate keep the arguments it saw (a memo) and show those. One tool already repairs its own: Pi's `edit` (`prepareArguments`), wrapped for the owner's computers. Its card approves a stretch of time on one PC, not the call, so it hides the arguments (`session-grant.ts`).
- **Remove when:** the task graph or a tool slot carries a parked call's name and arguments, or `getTask` returns a typed tool task input.

### L15 · pi-ai's types bring Node's globals into the browser session core

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** pi-ai 1.6.1's declarations import the provider SDKs' types, and `@anthropic-ai/sdk` references `@types/node`. Any program that imports a pi-ai type therefore gets Node's globals, with `types: []` or not. The web session core reaches pi-ai's message types through `src/protocol.ts`, so its no-DOM build (`tsconfig.session.json`, COD-245) still accepts `setTimeout`, `localStorage`, `WebSocket`, `navigator`, `crypto` and `console`. Only DOM-only names (`window`, `document`) fail.
- **MiPi:** `.oxlintrc.json` sets `no-restricted-globals` on `src/client/session/**` for the host globals (scope-aware, so a parameter named `window` is fine). The core takes them from `Platform` instead (`src/client/session/platform.ts`).
- **Remove when:** pi-ai's public types no longer pull in `@types/node` (or provider SDK types), so the no-DOM build alone rejects these globals. Then drop the lint override and check that `tsc -p tsconfig.session.json` fails on `setTimeout`.

### L16 · Runtime providers copy pi-ai's provider objects

- **Kind:** internals
- **Since:** 0.2.0-alpha.1
- **Upstream:** pi-ai 1.6.1's `Provider` lists its models through `getModels()`, and a provider made by `createProvider` (every built-in one) is a plain object of closures. There is no API to add models to a built-in provider or change a catalog model's limits; `models.json` custom providers do this only in Node, from a file.
- **MiPi:** `ProviderRuntime` (`src/agent/pi/models.ts`, COD-270) registers a built-in provider as a copy (`{ ...provider, getModels }`) whose list has the owner's custom models added and overrides applied, and relies on the copy streaming the same way. The list has one row per ID (MIPI-205): a custom model whose ID an offered catalog row has is left out, except that a price typed on it goes on that row, so the catalog's request flags and thinking map stay. COD-271 also copies the provider object to add Vault-first auth and guard its streaming closures. MIPI-93 narrows a built-in provider's copied catalog to the owner's chosen models (OpenCode Go with no list keeps its whole catalog), and moves its catalog models (and the owner's custom models on it) to an owner's endpoint override by replacing the endpoint they share (`endpointRebase`), so each API keeps its own path; the copy's own `baseUrl` is set to the override too, which pi-ai passes to a provider's model refresh. `test/contract.test.ts` checks that each built-in factory still builds, and that a custom provider made by `createProvider` dispatches each bundled API.
- **Remove when:** pi-ai lets a `Models` collection add models to a registered provider or override a model's limits, or a provider stops being a plain object (then wrap it with delegating methods).

### L17 · Conversations on a retired model move to the default

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.8.0 fails every run of a conversation whose stored model `Models` no longer has (`no_model`, "Model … is not available"), and offers no fallback model. pi-ai drops catalog models between versions: 1.8.0 dropped OpenCode Go's `hy4-flash-free`, which 1.7.0 had, so chats set to it stopped answering after MIPI-104.
- **MiPi:** when the agent opens, `replaceRetiredModels` (`src/agent/retired-models.ts`, MIPI-105) moves every conversation whose model a built-in provider's catalog no longer has, and the owner didn't add, to the agent's default (a retired default goes back to the lane's model), and tells the owner once. A model that is only off is left alone. It runs again only when the catalog fingerprint changes. `test/retired-models.test.ts` pins the built-in catalog, so an upgrade that removes models names them.
- **Remove when:** Pi Durable lets a host choose a model for a conversation whose stored one is gone, or pi-ai keeps retired ids as aliases.

### L18 · Queued inputs are withdrawn inside MiPi's own commit

- **Kind:** internals
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.8.0 withdraws one queued input with `Submission.abort()`, which is a commit of its own. From 1.11.0 `Conversation.abort()` returns the inputs it withdrew, but only to its caller, so a restart in between would lose their text. A tool has no submission handle at all, and `removeInboxItem` isn't exported.
- **MiPi:** `takeQueuedInputs` and `settleWithdrawn` (`src/agent/pi/durable.ts`, MIPI-71) take the item out of the `pi.inbox` document and settle its submission as `Submission.abort()` does. Being one commit, "Send now" can't lose a message or send it twice, a Stop stores the text it withdrew, and an archive also withdraws the inputs an abort keeps (`onAbort: "keep"`). A parent's Stop or Redirect of a worker (MIPI-157, `worker-control.ts`) withdraws only the cancelled assignment's inputs there (`bot:<parent>:`), and its answer waiting in the parent's own inbox, in the commit that records the control. `keepQueuedInputs` marks every other queued input `onAbort: "keep"` for that abort, whichever door sent it, and `releaseQueuedInputs` takes the marks off after it. The owner's Stop of a bot that works for another (PR 4, `beginOwnerStop`) takes both in one commit: the parent's cancelled work and the owner's unread messages, whose text the record keeps. `Conversation.abort()` aborts whatever run is live and takes no run id, so a worker's next assignment, started in the instant between the check that the cancelled one still runs and the abort, would be aborted with no notice. `test/run-control.test.ts` runs all three on a real harness.
- **Remove when:** Pi Durable can withdraw a submission inside a caller's commit (`tx.withdrawSubmission`, or `Submission.abort(tx)`), in a tool's commit too, and abort only a named run.

### L19 · An empty write starts the queue after a Stop

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** inputs kept through `Conversation.abort()` wait for the next input, queued write or continue (Pi Durable 1.8.0). A continue joins the run's inputs (`pi.live.run.inputs`), so a run of kept reminders or bot work would no longer be only that: it would escape its round limit and the daily run cap, and `NO_SEND` would be answered aloud.
- **MiPi:** after a Stop, `RunControl` (`src/agent/run-control.ts`, MIPI-71) admits an `app.queue-resumed` write, with `edits: []` unless it carries the half answer (L28). Pi Durable counts an empty `edits` as affecting the context, so the write runs the queue; it adds nothing to the prompt. A worker Stop (MIPI-157, `worker-control.ts`) does the same; a worker Redirect skips it, because admitting its replacement starts the queue. All three first queue an `app.work-cancelled` write, a note that the model reads (`stop-notes.ts`; the owner's ordinary Stop since MIPI-196), in the commit just before the abort. They rely on an abort leaving queued writes in place and on a boundary placing writes before inputs, so the note comes before whatever runs next. With only that note queued, the empty write places it and starts nothing. When the owner stops a bot's work for a parent (PR 4), the parent's chat gets an `app.work-cancelled` write too, in a commit after the abort. So does each other parent whose work was in a run that one parent stopped or redirected (MIPI-177), in a commit of its own, since a commit takes one admission. It relies on such a write being placed at once in an idle chat without starting a run.
- **Remove when:** Pi Durable can start a conversation's queued inputs without adding an input of its own.

### L20 · Model defaults can come from another provider's catalog

- **Kind:** choice
- **Since:** 0.2.0-alpha.1
- **Upstream:** pi-ai scopes catalog models to a provider. A compatible gateway can offer the same model under a bare or vendor-prefixed ID.
- **MiPi:** `lookupCatalogModel` (`src/agent/pi/models.ts`, MIPI-137) looks a discovered or typed ID up in the provider's own catalog, then in the other shipped catalogs, then once more without one leading `vendor/` segment. A match in another provider's catalog lends its limits, input types and thinking support, and to a custom model on Google's API its request flags (`compat`, from pi-ai 1.11.0); the target provider keeps its own API, and pricing starts blank. MIPI-143 uses the target’s published discovery facts ahead of borrowed facts when available.
- **Revisit when:** pi-ai exposes provider-neutral catalog facts that model discovery can use.

### L21 · Supply the OpenCode Muse end-user identifier

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** pi-ai 1.8.0 sends the OpenCode session header but has no separate end-user identity option for Responses. OpenCode reports this as a missing identifier on Muse ([issue #43593](https://github.com/anomalyco/opencode/issues/43593)).
- **MiPi:** the OpenCode optional extension (MIPI-143) registers a payload adapter that sends a provider-scoped hash of the Durable Object's ID on official Muse Responses routes. The model seam calls the adapter through pi-ai's public payload hook for both request entry points.
- **Remove when:** pi-ai accepts and sends a stable end-user identity for this route.

### L22 · A jump to an old message merges a window below the live one

- **Kind:** internals
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.8.0's `ConversationTranscript` grows only from the live view (`merge`), downward one page at a time (`loadEarlier`), or into a gap (`fillGap`). It has no call to load a window around an entry far below what it holds.
- **MiPi:** `SessionClient.openEntry` (`src/client/session/session-client.ts`, MIPI-132) loads up to 25 entries up to a search hit and 25 after it with `conversation.entries`, and passes them to `merge` as a view of their own, with the live view's `conversation` and `docs`. This relies on `merge` covering a range below the known one by opening a gap up to the entries held (`#cover`), keeping `resume` and the tail, and on the merged view being the last one only until the next live view arrives. `test/contract.test.ts` merges a lower window and checks the gap, `resume`, `fillGap` and a later live append.
- **Remove when:** `ConversationTranscript` can load a window around an entry, or `merge` documents lower windows as supported.

### L23 · Limit images before provider dispatch

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.8.0 resumes with original messages when beforeRequest throws.
- **MiPi:** The image seam takes Pi's `imageLimits` for the model and clamps them to MiPi's own. The generation hook projects older images for each attempt. Both stream methods check the resulting messages independently before dispatch.
- **Remove when:** Pi offers a mandatory request budget gate that survives hook failure.

### L24 · Guard tool images before tool settlement

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.8.0 reports exceptions from an `afterTool` hook and proceeds with the previous result. The tool result entry and tool task settlement share one commit. Text output limits are applied after `afterTool`.
- **MiPi:** The final tool hook catches failures and replaces unverified image output. Core ties in-flight image reservations to tool task identities and stops counting a reservation when the task settles on the session line, where the stored entry is visible to the active-context scan.
- **Remove when:** Pi offers a mandatory result validator and atomic host admission in the tool result commit.

### L25 · Remote machines use pi-env agent, with MiPi as its gateway

- **Kind:** internals
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable reaches a machine over SSH or through `pi-env agent`, which dials out to a relay. SSH can't run from a Worker (no `ssh` binary, and the PC accepts no inbound connections). The agent's relay protocol is Radius', readable in `packages/env/docs/agent.md` and `packages/env/daemon/src/agent/` but not a published API, and pi-env's TypeScript client imports `node:*`, so it can't run in workerd. Upstream marks the Windows scheduled task unvalidated as of pi-env 1.9.1.
- **Upstream link:** https://github.com/earendil-works/pi/blob/v1.12.0/packages/env/docs/agent.md https://github.com/earendil-works/pi/blob/v1.12.0/packages/env/docs/protocol.md https://github.com/earendil-works/pi/pull/13110 https://github.com/earendil-works/pi/pull/13170
- **MiPi:** remote machines use upstream `pi-env agent` with MiPi as its gateway (MIPI-153). The computers extension (`src/extensions/optional/computers/`) relies on the exact `/v1/oauth/token`, `/v1/servers/<serverId>/connect` and `/v1/servers/<serverId>/channels/<connectionId>` paths (`routes.ts`); the token endpoint's `client_id=pi-env`, enrollment-code and refresh grants, `organization_id` and `principal_id`, and `server_id_claimed` and `server_id_mismatch` errors (`relay.ts`); the host socket's `pi-server.host.v5` subprotocol, `replace=1` and 1012 "Server host replaced" rule, and version-2 `connection_open` and `connection_close` control messages and owner principal; the runtime's exact version-2 `{"type":"ping","version":2}` auto-response (serde_json's sorted keys); the channel socket's `pi-server.channel.v1` subprotocol, `{"type":"pi-env","token":"<hex>"}` text head and `PI-ENV <token>\n` sync line (`session.ts`); and wire protocol 1 frames, ping, `hello` and `exec` (`frames.ts`, `session.ts`, `admin.ts`). `check` reports a PC on another version. `test/computers.test.ts` plays the agent's side of the relay protocol.
- **Device setup (MIPI-164):** The edge serves `/v1/pair/install.sh` and `/v1/pair/install.ps1`. They verify the npm archive against the integrity pinned next to `PI_ENV_VERSION` (`install.ts`) and delegate installation and repair to the upstream binary. In pi-env 1.12.0 `pi-env install` uses `POST /v1/oauth/device` with `client_id=pi-env`, `scope=host offline_access` and its lowercase UUIDv4 `server_id`. It reads `verification_uri_complete` or `verification_uri` and `interval`, polls `/v1/oauth/token` with `urn:ietf:params:oauth:grant-type:device_code` and `device_code`, and adds five seconds on `slow_down`. MiPi keeps both code hashes in private SQL, validates the device request before it wakes the agent, and exchanges the code for tokens after approval in the owner's Settings. The installer delegates service stop, binary replacement and rollback on failed enrollment to upstream, except on Windows: `stop_agent` there never waits for the old process (`alive()` is always false), so replacing its running binary fails with os error 5, and a failed copy leaves the task stopped. `install.ps1` therefore reads the data folder from `pi-env paths --json` and the task name from `agent.json`, stops the task and any process running the installed binary, waits, and starts the task again when the install fails. `test/windows-install-smoke.mjs` runs it on Windows in CI. Remove that part once the pinned release waits and restores; 1.12.0 still does neither. pi-env's task also opens a console window that ends the agent when it is closed, so `install.ps1` changes the task's action to `wscript.exe` and `launch.js` (`WINDOWS_LAUNCHER`, MIPI-163), which runs the command pi-env gave the task, hidden. Ending a task ends only the process it started, so `launch.js` also starts a second `wscript.exe` that ends the agent once the first is gone. Remove that once `pi-env install` registers a Windows task with no window. With pi-env's own task too, `uninstall` failed with os error 5 while its agent ran, seen on 1.11.0; 1.12.0 still doesn't wait for the agent to exit (MIPI-166). From 1.11.0 an install keeps an installed binary of the same or a newer version, and changes nothing at all while that runs as the same service (`unchanged()` in `mod.rs`); `--force` would override both. The scripts don't pass it, since they use pi-env's default folder and service, which another app of Pi's may share. `install` without a code, also with `--force`, keeps an enrollment for the same gateway and asks nothing (`kept()` in `mod.rs`), and the device flow always makes a new `server_id`, so a revoked PC is brought back only with a code bound to it: both scripts take one in a variable (`MIPI_CODE`, `$MipiCode`) and pass it with `--code-stdin`. [Device client source](https://github.com/earendil-works/pi/blob/v1.12.0/packages/env/daemon/src/agent/oauth.rs), [service source](https://github.com/earendil-works/pi/blob/v1.12.0/packages/env/daemon/src/agent/service.rs).
- **Uninstalling (MIPI-185):** from pi-env 1.11.0, `pi-env uninstall` first sends `POST /v1/oauth/revoke` (RFC 7009) with `token` (the refresh token), `client_id=pi-env` and `token_type_hint=refresh_token`, and removes nothing unless the answer is `200` ([source](https://github.com/earendil-works/pi/blob/v1.11.0/packages/env/daemon/src/agent/oauth.rs)). 1.10.0 never calls it. MiPi ends the grant by the current or the previous token's hash, whatever its expiry.
- **Remove when:** upstream publishes the relay protocol as an API with a Web-standard client, or offers a Workers-native gateway. **Revisit** on every pi-env release: `scripts/upgrade-pi.ts` pins `pi-env` in lockstep with `@earendil-works/pi-durable`, `scripts/check-pi-env.ts` checks offline drift in `pnpm check`, and `test/pi-env-protocol-smoke.mjs` runs the real daemon in `check.yml` and `canary.yml`.
- **Milestone 3b:** the folder tools and picker use protocol 1's `realpath`, `opendir`, `readdir { handle, max }` and `close`, with `info.kind` and `info.size` (`files.ts`).
- **Milestone 4:** Pi Durable's `read`, `edit`, `write`, `bash` and `powershell` run over MiPi's own `ExecutionEnv` (`env.ts`), since pi-env's `RemoteExecutionEnv` needs `node:*`. It also relies on protocol 1's `open` with `noFollow` (which may report `SYMLINK` or `NOT_REGULAR`), `pread`, `lstat`, `fstat`, `scanLines`, `write` with `parents`, `exec` with `argv` and `window`, `skipped` on output events, and a cancel frame that stops `exec` and `scanLines` (`session.ts`). Three things upstream doesn't offer: `write` has no `noFollow`, so a link put in place between MiPi's check and the write is still followed; Pi's `edit` decodes any bytes as UTF-8 and writes the result back, so MiPi refuses a file that isn't valid UTF-8; and Pi's `read` sends images as they are and asks for no `noFollow`, so the environment refuses images and always adds it. `read` raises Pi Durable's output cap so a whole page and its tags reach the model (`pi-tools.ts`). `test/contract.test.ts` pins which operations each tool uses. On Windows, a cancel frame (Stop) ends everything a command started, Git Bash's children included, since pi-env 1.11.0 ([#13110](https://github.com/earendil-works/pi/pull/13110), [#13170](https://github.com/earendil-works/pi/pull/13170)); `test/pi-env-protocol-smoke.mjs` checks it on `windows-latest`. From Pi Durable 1.11.0, `read` and `edit` try other spellings of a path that isn't there as written (macOS names, Unicode spaces): each goes through `absolutePath`, where the folder and denylist rules are, which the contract test pins too.
- **Commands cut off after they ended (MIPI-251):** from pi-env 1.12.0 a `timeout` error carries `exitCode` and `exitedAfterMs` when the command's own process had ended and only what it left running still wrote to its output ([#11613](https://github.com/earendil-works/pi/issues/11613)). `session.ts` takes them only as a whole, valid pair (an exit code is at most an unsigned 32-bit value), `env.ts` gives them as `ExecutionError.exited`, and Pi's `bash` and `powershell` put them in their message. A PC on 1.11.0 sends neither, and the message is as before. A child that keeps the output open without writing causes no timeout: pi-env answers after 100 ms of silence.
- **Output for programs:** from Pi Durable 1.12.0 `bash` and `powershell` give a calling tool up to 1 MiB, read back from the spill file, which holds the text before MiPi made it safe. The wrapper keeps `outputWindow: undefined`, which turns that off, never passes on a spill file, and drops `structuredOutput` (`pi-tools.ts`).
- **Writes:** pi-env 1.12.0's staged writes (`stagedWrite`, [#13621](https://github.com/earendil-works/pi/issues/13621)) are for content sent in several frames. MiPi sends at most 4 MiB in one, so a lost connection never delivers half a file, and it doesn't use them. A write still isn't atomic: the PC or its agent crashing during it can leave a part of the file.
- **macOS, not served today:** from pi-env 1.12.0 `install` starts the agent through the Pi Roam app when that is installed (its `Info.plist` has `PiEnvAgent`), so macOS's privacy prompts name Pi Roam, and the agent doesn't start once that app is moved or deleted, until `install` runs again. `install.ts` offers Linux and Windows only.

### L26 · A stopped tool call says its outcome is unknown

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.12.0 ends a call that an abort stopped with "Tool X was aborted" (diagnostic code `aborted`), also when the tool was already running and declares `replay: "unsafe"`. For a call that a restart cut off it does say "may have partially run".
- **MiPi:** the `stopped-tools` extension (`src/agent/stopped-tools.ts`, MIPI-157) rewrites that diagnostic in an `afterTool` hook, for tools that aren't `replay: "safe"`, once their slot in `pi.live` is `running`. A `pending` call hasn't started, and a `sleeping` one waits for the owner's yes (at core's gate, or through `awaitApproval`) before it acts. It relies on the code `aborted`, on that diagnostic being the last one, and on the slot's status still being there when the abort settles the call. A worker's Stop or Redirect reads the new code (`outcome_unknown`) back from the results stored after the abort, and tells the parent. It counts Pi Durable's own `interrupted` too: after a restart between the control's first commit and the abort, the call's recovery may end it first. So the control notes in that first commit where the worker's entries stood. `test/stopped-tools.test.ts` runs both on a real harness.
- **Known gaps:** an `afterTool` hook gets no task checkpoint, so it can't see that a call reached `execute` when the slot doesn't say so. Both gaps leave Pi Durable's "was aborted" standing.
  - **A restart right after a Stop.** Pi Durable stores the slot's `running`, and the tool's progress, up to `persistWithinMs` (1 second) late; only the `execute` checkpoint is stored at once. If the owner's Stop or an archive marks a call within that second, and the Durable Object restarts before the slot is stored and the call has ended, the stored slot still says `pending`. A worker's Stop or Redirect reads `pi.live` in its commit before the abort, which stores the slot first. Without a restart the slot is read from memory, so an ordinary Stop is right.
  - **A call that parks after it acted.** A `sleep` or `wait` sets the slot to `sleeping` or `waiting`. No tool does this today: every park is `awaitApproval`, before the tool acts. A tool that starts outside work and then parks (MIPI-25's `sandbox_exec`, a polling tool) must be told apart from one still waiting for a yes before it ships.
- **Remove when:** Pi Durable says that an aborted call that had started may have partially run, going by the task's checkpoint (`execute`, or `parked` after it acted) and not the slot. A checkpoint on `HookApi` would close the gaps here too.

### L27 · A response is cut short with a made-up tool call

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.12.0 places a steer only after a tool round or a final answer, never while the model thinks or writes, and has no pause: an abort ends the run and settles every input it answers.
- **MiPi:** when a steer waits, `cuttableStream` (`src/agent/pi/cut-stream.ts`, MIPI-157) stops the provider's response and ends it as one call to `mipi_pause`, a tool that doesn't exist (known by its id, so a model that makes up that name itself gets the usual error), so the ordinary tool round places the message in the same run. `src/agent/pauses.ts` decides when, wraps `streamSimple` of the agent's models and takes the call and its result out of every request; its `afterTool` hook turns the "not available" error into a plain result. `RoundBudget` doesn't charge the round, and the web's session state hides it. It relies on `classify` starting a round for `toolUse`, on a call to a tool the request didn't offer still settling through `afterTool`, on `beforeRequest` running before each attempt's `streamSimple` with the chat's `pi.provider` session, and on `completeSimple` (compaction, side calls) calling the inner models' own `streamSimple`.
- **Known gaps:** only an answer that stays in the chat is cut mid-text: one that leaves it (`answerLeavesChat`) is the run's last message alone, so its text is finished first. Going on from the cut is up to the model, told by a note on the message that cut it (`CUT_NOTE`, in the request only, and never on a note of MiPi's own that a boundary placed before that message: `noteKind`); one that starts again anyway repeats itself in the chat. The round counts in `pi.live.run.turns`, so it uses one of a reminder's 8 rounds or a bot's 20. A compaction's summary request, which Pi Durable writes as text, names the call. A response cut short reports little or no usage, so its tokens are missing from the spend, as for a Stop.
- **Remove when:** Pi Durable can place a steer while a response streams, keeping the run.

### L28 · The model gets back the text a Stop cut off

- **Kind:** workaround
- **Since:** 0.2.0-alpha.1
- **Upstream:** an abort saves the unfinished answer as an assistant entry with `stopReason: "aborted"`, which Pi Durable 1.12.0 leaves out of the context (`EXCLUDED_STOP_REASONS` in `harness/context.js`) and pi-ai out of every request (`transform-messages.js`). The owner still sees the text, but the model doesn't, so it can't "carry on" or "make that shorter", and it finds the stopped request unanswered.
- **MiPi:** after the owner's ordinary Stop, the `app.queue-resumed` write (L19) carries an edit that replaces the aborted entry's messages with its text alone, as an answer that ended with `stop` (`#keepHalfAnswer` in `src/agent/run-control.ts`, MIPI-196). Thinking, tool calls and text signatures are left out, since a provider can refuse them back incomplete, and the usage is zero, since Pi Durable sizes the context by the newest answer's usage. The entry itself is unchanged, so the chat shows it as before. It relies on an edit's messages taking the place of the entry's own before aborted ones are left out, on edits outside the active context doing nothing, and on the entry coming before the Stop's note. Work another bot handed over gets no text back, by choice: it was cancelled for good.
- **Known gap:** a message that starts a run between the abort and the next commit has the note in its first request, but the text only from its next step.
- **Remove when:** Pi Durable can keep an aborted answer's text in the context.

### L29 · MiPi's own data on a user entry

- **Kind:** choice
- **Since:** 0.2.0-alpha.1
- **Upstream:** Pi Durable 1.12.0 places an input as the entry its `entry` names: a kind and data "the transcript shows, such as its author". It reserves `pi.` kinds for itself, by convention only, and has no field for an input's author.
- **MiPi:** a message from a bot, the relay or a plug's sign-in is admitted with `kind: "pi.user"` and its sender under `mipi` in the data (`sentBy` in `src/agent/message-sender.ts`, MIPI-253). A kind of MiPi's own would drop it from everything that reads user messages, search included. `src/lib/message-origin.ts` reads it back as stored data and falls back to the message's stamp. The model never gets it, and it is for display only. `test/contract.test.ts` checks a placed and a queued input.
- **Revisit when:** Pi Durable has its own field for an input's author, or starts to use or refuse data on `pi.user`.

## Closed

### L6 · No long cache retention for Go's Anthropic-format models

- **Kind:** watch
- **Since:** 0.1.0-alpha.5
- **Closed:** 0.2.0-alpha.1. pi-ai asks for the long retention (`cache_control` with `ttl: "1h"`) unless a model's compat turns it off, and none of OpenCode Go's Anthropic-format models does: seen in the requests of pi-ai 1.10.0 and 1.11.0. `CACHE_RETENTION` already asks for it, so there was no code to remove.
