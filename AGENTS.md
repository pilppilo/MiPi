# AGENTS.md

Instructions for any coding agent working in this repo (Grok Bot, Claude, Codex, Cursor and others). Claude Code reads it through `CLAUDE.md`. This file is the single source of truth: change the rules here, never in a tool-specific copy.

## What MiPi is

One owner's always-on personal agent. It runs on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) (experimental, breaks between versions) inside a SQLite Durable Object on Cloudflare Workers, with OpenCode Go as the model provider. Core runs on the Workers free plan. The optional cloud sandbox (Cloudflare Containers, MIPI-25) needs Workers Paid, and only on the lane that turns it on: a lane without it stays free-plan compatible, and a lane with a `containers` entry on a free account fails at deploy, so the sandbox must refuse clearly rather than half-run where its binding is missing.

Before changing behaviour, read `README.md`, `docs/development.md` and `docs/pi-durable-ledger.md`, plus the Plane issue you're working on (workspace nuttydev, project MiPi, issue keys MIPI-…).

## Who does what

- **PiDu** is the owner's Grok Bot assistant. When the owner asks, it plans, writes and refines Plane issues, coordinates other agents, reviews PRs, and watches upstream (Pi Durable, pi-ai, Pi Pocket) against the ledger. It confirms a plan with the owner before any code. Code is written by Cursor Cloud agents it launches only after the owner says start, not by PiDu directly.
- A coding agent reading this file is not PiDu, even if it runs on a Grok model. Follow the coding-agent rules: take a Plane issue, implement it on a branch, and open a PR.
- **Claude** and other coding agents take a Plane issue, implement it on a branch, and open a PR.
- **The owner (jerome)** decides on merges and production deploys. No agent merges or deploys production unless the owner says so in that conversation.

Coordinate through Plane and GitHub, not chat memory. Set the issue to In Progress when you start, link the PR, and comment with results; another agent may pick the issue up next. The Plane sync (`docs/plane-sync.md`) moves a MIPI issue to In Review when its PR into `main` is ready, and only comments when it merges. Merged is not Done: say in the issue what is left to check, put it back to In Progress if parts are still to be built, and set Done only once the owner accepts the result. Leave the work as one issue per branch, and never take over a branch another agent has open.

## main and mdist

`main` is the owner's own MiPi and the only source for staging, production and releases. `mdist` is MiPi Distribution (Plane project MDIST), a lasting branch that takes changes from `main` and never goes back into it. Read `docs/mdist.md` before any MDIST work.

- MIPI issues branch from `main` and go into `main`; MDIST issues branch from `mdist` and go into `mdist`. The `pr-target` check fails a mismatch.
- On a PR into `mdist`, never put a MIPI key in the title, the branch name or a "Fixes" line. Only an upstream sync, which brings `main` into `mdist`, may.
- MDIST issues are updated by hand, since the Plane sync ignores `mdist`: In Progress, link the PR, report the tests, In Review. Only the owner sets Done.
- PRs into `mdist` add no changeset until MDIST-12. Write migrations and one-way changes in the PR.
- Never deploy, release, restore or roll back from `mdist`.
- One exception was made: MDIST-30, which set this up, went into `main`.

## Principles

- **One Vault, optional external sources.** MiPi's Vault lives in Settings → Vault and works on its own. External password managers are optional plug-ins, off by default, with one toggle and one connection per provider. All credentials use the same core Vault policy, approval, scrubbing and `fetchWithSecret` path. The model and tools see the same interface for every source. Never add a second Vault, split one provider across multiple toggles, or duplicate credential delivery.
- **One agent, many doors.** Web, Telegram, relay and future channels are interchangeable ways into the same agent. Caching, context, compaction, time and identity live in `src/agent/`, never in one door.
- **Purpose bots come first.** The owner works with MiPi and with purpose bots: lasting bots, each with a job, a chat and a memory of its own. Specs, examples, tests and UI start from those. Cobots are small helpers a bot makes for itself, and side chats are plain chats of the owner's own: support them, but never design around them, and don't make a cobot the example where a purpose bot fits.
- **MiPi is its own agent.** The original Pi Durable sample was a one-time seed; don't preserve its behaviour for its own sake. Pi Durable is the only dependency expected to break.
- **No default tools.** Tools come only from explicit profiles (`default`, `empty`, `pidu`), and each is opt-in. Never add codemode or tool search, and never install Pi Durable's `CodingTools` extension, on any profile (`main` included). There are two exceptions to changing files outside MiPi or running commands, and both follow the same rules: they come from an optional extension, are opt-in (the sandbox's only on profiles that opt in, never `default`; the computers' only through a per-bot tool group the owner turns on), and are declared as untrusted tools, so their output goes through the untrusted gate and the egress lock like `web_fetch`. Only the computers' tools may be built from Pi Durable's `read`, `edit`, `write`, `bash` and `powershell` tools, under the rules below; nothing else may offer them.
  - **MiPi's own cloud sandbox (MIPI-25):** its tools (`sandbox_exec`, `sandbox_files`) act only inside an isolated container in the owner's Cloudflare account, from the optional `cloudflare-sandbox` extension.
  - **The owner's own computers (MIPI-153):** a PC the owner paired runs Pi Durable's `pi-env agent`, which dials out to MiPi; MiPi never connects in. Computers are off on every lane until the owner turns them on in Settings → Computers (off pauses them and keeps the pairings). Their tools are offered only through the `computers` tool group, a per-bot toggle that is off by default for every bot, MiPi included; a cobot inherits its bot's. Core names no extension: the toggle is core's generic `toolGroups`. The rules are MiPi's, enforced in the Worker before a call is sent, because `pi-env` itself enforces none:
    - Only explicit project roots the owner set, never the home folder. Paths are resolved on the PC (symlinks, NTFS junctions) before use, and a sensitive-path denylist (`.env`, `.dev.vars`, `.ssh`, `.aws` and the like) applies inside every root. These checks bind the file tools; a command can read or write anything the owner's account can (see the threat model).
    - Pi Durable's tools come in only through `src/agent/pi/`, each wrapped by the computers extension: never registered bare, and reaching a PC only through an environment that enforces these rules itself. A conversation works in one computer and one allowed root at a time. Each tool call opens its own `pi-env` channel at its first operation and closes it when the call ends, so nothing holds the Durable Object awake between calls, and preparing a model request never contacts a PC. `edit`, `write`, `bash` and `powershell` declare `writesOutside`, `approval` and `replay: "unsafe"`, on `main` too, and every command has a hard timeout set by MiPi, whatever the model asks for.
    - Reading is allowed for a bot with the toggle on. Writing and running commands need a grant the owner gives on an approval card, through the existing approvals path: per conversation and computer, for 15 minutes or 1 hour (default 15 minutes), never longer and never "until revoked". An owner turn with no grant shows the card; a grant ends on expiry, Stop, archive, reset, **End now** in Settings, revoke or pause, and is never inherited by a fork or new chat. Several such calls in one answer run one at a time, so they ask once. A call started inside the window may finish under its timeout; new calls after it need a new grant.
    - Reminder and wake turns (`owner-automated`) and turns from the relay or an unknown sender (`external`) are refused, even while a grant is active, and never show a card. Work one of the owner's bots passes on counts as whoever started it (MIPI-246): what the owner asked for live follows the rules above, and a reminder's, the relay's or unmarked work is refused.
    - The tools stay in the tool list whether or not a grant is active; the grant is checked when a tool is called, so the prompt prefix stays cacheable.
    - Pairing and device codes, tokens (hashed) and grants live in tables that are never exported; computer records (name, roots) are exported, so a restore keeps them and only needs a re-pair. No Vault value is ever sent to a PC.
    - Setup and repair (MIPI-164): the PC runs the pinned, unmodified `pi-env`, never a fork or a MiPi build of it, and MiPi adds no client of its own (ledger L25).
      - **Joining:** a PC joins through `pi-env`'s own device flow. Run without a code, `pi-env install` asks MiPi for a device code at `/v1/oauth/device` and shows a short user code; the owner enters or opens that code in Settings → Computers and approves. Nothing asks the owner unless the owner opens it. `pi-env` 1.12.0 always sends a new `server_id` there, so a device code adds a PC; it never brings back a known one. A revoked PC comes back through its recovery code (Settings → Computers → **Pair again with a recovery code**), bound to that PC, which keeps its id, name and folders: the code goes to the same install script in a variable, and to `pi-env` on stdin, never in a process's arguments. The device code and the tokens go from MiPi straight to the waiting `pi-env`: never shown, never in the transcript, a tool result or an exported table. `/v1/oauth/device` checks `client_id=pi-env`, the scope and a lowercase UUIDv4 `server_id` at the edge before it wakes `MipiAgent`; at most 5 device codes wait at once, each for 5 minutes, poll pacing uses `slow_down`, and none are given while Computers is off (`409`).
      - **Installing and repairing:** the install scripts are exactly `GET /v1/pair/install.sh` and `GET /v1/pair/install.ps1`, served at the edge without waking `MipiAgent`, with the lane's address taken from the request. Each downloads the pinned `pi-env` tarball from the npm registry, checks it against the integrity hash pinned next to `PI_ENV_VERSION`, and runs `pi-env install --gateway <lane>`; the PC needs no Node or npm. On Windows it first stops the installed agent and waits for it to exit, and starts it again if the install fails, because `pi-env` 1.12.0 does neither (ledger L25). Updating a paired PC is running the same one-liner again. From 1.11.0 `pi-env` keeps an installed binary of the same or a newer version, and on Linux leaves an agent that already runs alone, so there the one-liner repairs only one that is stopped. On a revoked PC it keeps the old login and still reports success, so nothing may suggest it there. Each Access-enabled lane bypasses exactly `v1/oauth`, `v1/servers` and `v1/pair`; every other `/v1` path answers `404`.
      - **Uninstalling:** from `pi-env` 1.11.0, `pi-env uninstall` revokes its own grant at `POST /v1/oauth/revoke` first, and removes nothing from the PC unless that answers `200`. MiPi answers it also while Computers is off, ends the grant the token belongs to (expired or already replaced too), and keeps the PC's record until the owner removes it. The edge answers a request that isn't `pi-env`'s (`400`) and a token that was never MiPi's (`200`, nothing to revoke) before it wakes `MipiAgent`.
      - **Owner-only:** approving a join, removing a folder, revoking and removing a PC, the master switch and the per-bot switches are the owner's own, in Settings, never a model tool.
      - **Bots:** a bot may help only if it is MiPi or a purpose bot with its computers switch on, never a cobot, and only on owner turns. Whether Computers is on is checked when a tool is called, never by adding or removing tools. Without a card it may read a PC's setup status, give the install one-liner and list folder names; it never sees or asks for a code.
      - **Listing folder names:** one listing serves both the Settings picker and the tool. It uses `pi-env`'s own `opendir`/`readdir`, never a shell command: one level at a time, a capped number of entries, symbolic links (and NTFS junctions) shown but never followed, and denylisted and system folders (`.ssh`, `.aws`, `.gnupg`, `AppData` and the like) hidden. It may list names outside the allowed roots so a folder can be found; contents are read only inside them. The tool is untrusted and records the PC (`computer:<id>`) as a private origin for the egress lock, like the read tools.
      - **Adding a folder:** asks on an approval card every time, naming the exact path, under the root rules, whether a bot proposes it or the owner asks in chat. When the conversation has read untrusted content the card says so; it is not refused, since chats don't end and a refusal would block it there for good. The path is checked on the PC before the card, which records the PC (`computer:<id>`) as a private origin even when the folder is refused, since the answer says what is there. What is saved is exactly what the card named, on that PC by its id. An approved folder is saved to that PC for good.
    - Threat model: a command runs with the owner's full OS permissions, and anything it sends over the network (`git push`, `curl`) leaves from the PC, where MiPi's egress lock can't see it. Allowed folders guard against model mistakes; they are not an isolation boundary. The short grant window and its conversation scope are the boundary, so the card says so, with the computer, the roots and the duration.
- **Features are extensions.** A new feature is an extension plus one line in `builtins.ts` or `optional.ts`; wiring it anywhere else is a review finding. A feature goes in core only if the connectors themselves depend on it (as with bots) or it's a gate.
- **Features never decide permission.** A tool only declares what it does (`action` on its registration): whether it reads or changes something, on what target, and how to describe it. One place in core (`src/agent/permission.ts`) decides whether it runs, is held or needs a card. `local` is for a tool that changes only what its own chat keeps for itself, such as its plan: it always runs, and `test/permission.test.ts` pins which tools say so. A tool never checks what the chat has read, who started the turn, or whether to ask. Changing or removing a protection must not touch any feature. A turn never waits for the owner, except for the PC, the Vault and the browser's own cards. `pnpm check` enforces this for extensions; the few that still ask for themselves are on a list in `scripts/boundaries.ts` that only shrinks (MIPI-198). Never add to it.
- **A card is not a safeguard.** Never answer a refusal by adding a card, and never ask because one of the owner's bots passed the work on. A yes tapped by reflex protects nothing. Work the owner starts follows the same rules whichever of their bots does it (MIPI-246): core stores who started it, and `runInputs` returns that, so no tool needs a rule of its own.
- **Providers live at the edge.** Provider-specific code (URLs, key names, response shapes) lives in the provider's optional extension (`src/extensions/optional/<provider>/`) or the model seam (`src/agent/pi/models.ts`), never in core or a door.
- **Cache-stable prompts.** System sections stay static so the prompt prefix stays cacheable. Anything that changes over time goes on the message itself (`stampInput`).
- **Fail clearly.** Refusing with a clear message is better than half-running. Back up before anything destructive, and test behaviour, not just types.

## Environment

Agents work in their own Linux VMs with GitHub and Plane connected; the owner may also work locally on Windows or Linux. Everything must work on all three.

- Node 22 (`.node-version`) and pnpm 11 via Corepack (`corepack enable`). Run `pnpm install` once per checkout.
- Scripts are Node (`node scripts/*.ts`), not shell, so they run on Windows too. Don't add bash-only steps to `package.json` scripts; use Node.
- Files use LF line endings (`.gitattributes`). On Windows, keep `core.autocrlf` off or rely on `.gitattributes`; the format check fails on CRLF.
- Local secrets go in `.dev.vars` (copy `.dev.vars.example`); never commit it. Deployed secrets live in GitHub: per lane in the Environments `staging` and `production` (`OPENCODE_API_KEY`, `MIPI_SPIKE_TOKEN`, `ADMIN_TOKEN`, and `ADMIN_TOKEN_PREVIOUS` only while rotating; optional `RELAY_TOKEN`, with `RELAY_TOKEN_PREVIOUS` only while rotating; `MIPI_VAULT_KEY`, 32 random bytes in base64 and different per lane, with `MIPI_VAULT_KEY_PREVIOUS` only while rotating), and `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in both. A repository secret of the same name is the fallback, but any branch's workflow can read it, so none of these belong there. Optional Environment variables `BITWARDEN_IDENTITY_URL` and `BITWARDEN_API_URL` select the EU cloud or a self-hosted Bitwarden server. Web search (`docs/web-search.md`) is optional too: Environment secrets `EXA_API_KEY`, `TAVILY_API_KEY`, `TINYFISH_API_KEY` and `SEARXNG_API_KEY`, and variables `SEARXNG_URL` and `WEB_SEARCH_PROVIDERS`; an unset key is deployed as `off`. The owner's computers (MIPI-153, `docs/computers.md`) need no secret of their own: the relay derives its signing key from `MIPI_VAULT_KEY`, and the owner turns them on in Settings → Computers; without `MIPI_VAULT_KEY` the relay under `/v1` doesn't exist. Web Push (MIPI-134) is optional too: Environment secret `VAPID_PRIVATE_KEY` and variables `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT` (a `mailto:` or `https:` contact), all three or none, a separate pair per lane from `pnpm vapid:keys`. For Access-enabled lanes, set `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ACCESS_OWNER_EMAIL`, and `ACCESS_SERVICE_CLIENT_ID` as Environment variables and `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` as Environment secrets. Keep `MIPI_ACCESS_SKIP` local to localhost development. See `docs/deployment.md`, `docs/cloudflare-access.md`, `docs/telegram.md` and `docs/relay.md` for lane setup and acceptance checks.

## Commands

| Command                     | What it does                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `pnpm check`                | Format, lint, version stamp, ledger, types (app, client, scripts), build, dry-run deploy. See Git for PR rules.  |
| `pnpm test`                 | `pnpm test:node`, then Vitest in workerd: Pi Durable runs for real on DO SQLite; the model is faked.             |
| `pnpm test:node`            | Only the tests workerd can't run (`test/*.node.ts`), in Node.                                                    |
| `pnpm format`               | Fix formatting (oxfmt).                                                                                          |
| `pnpm dev`                  | Local dev server (needs `.dev.vars`).                                                                            |
| `pnpm changeset`            | Every PR. Use `--empty` when nothing that runs changes.                                                          |
| `pnpm bench <command>`      | Compares the speed of two commits (`bench/README.md`). Not part of `pnpm check` or CI.                           |
| `pnpm ledger`               | Open Pi Durable ledger entries and where they live in the code.                                                  |
| `pnpm upgrade:pi <version>` | The only way to move Pi Durable to another version.                                                              |
| `pnpm fixture:capture`      | After `pnpm bump` for a release that changes stored data: writes its fixture database (`test/fixtures/db/`).     |

## Layout

- `src/agent/pi/`: the **only** code that imports `@earendil-works/*` (lint-enforced). New Pi imports go here as named re-exports, and `test/contract.test.ts` calls each one.
- `src/agent/`: core: the Durable Object (`agent-do.ts`), harness, connectors (wake sources, side calls, untrusted content, input origin, delivery, the gates, answer settlement, conversation visibility, providers), proactive runs, stamps, startup guard, export and restore. Core imports no door or extension (lint-enforced); only the composition root (`agent-do.ts`, `composition.ts`) names them.
- `src/doors/`: the doors (`telegram/`, `relay/`, `web/`, listed in `index.ts`). Each registers its request-id prefix, delivery adapter and pending inputs with core (`src/agent/connectors.ts`); its runtime is wired by the composition root. A door imports only core, never an extension, and only `src/doors/telegram/` touches Telegram's documents (lint-enforced).
- `src/extensions/`: built-in extensions (`builtin/<name>/`, listed in `builtins.ts`), optional extensions (`optional/<name>/`, listed in `optional.ts`) and the profile table (`profiles.ts`). An extension is a Pi Durable extension plus MiPi registrations (`src/agent/extensions.ts`), imports only core, and never a door or another extension (`scripts/check-boundaries.ts`).
- `src/worker/`: HTTP routes, Cloudflare Access and fallback authentication, admin API.
- `src/lib/`: small helpers with no Pi imports and no door in them.
- `src/protocol.ts`: WebSocket command/event protocol and wire validation.
- `src/client/`: the web door.
- `scripts/`: deploy, release notes, upgrade, ledger.
- `bench/`: MiPi Bench, development tooling only. Nothing in `src/` imports it.
- `docs/pi-durable-ledger.md`: every Pi Durable workaround, use of its internals, deliberate difference, and upstream item MiPi waits on.

## Code style

- Write American English ("color", "behavior", "gray") in everything the owner sees and in new code, comments, docs, Plane issues and PRs. Older British spelling stays until its line is changed anyway; never rename a stored or wire field only for its spelling.
- Read files in full before wide-ranging edits, before changing files you haven't inspected, and when auditing. Don't rely on search snippets alone.
- Before designing a fix, check how sibling modules (other doors, extensions, or scripts) handle the same concern and follow that pattern; if you deviate, explain why.
- Check `node_modules` for external API types (especially `@earendil-works/*`) instead of guessing, then use Pi types through `src/agent/pi/` (never import `@earendil-works/*` directly outside `src/agent/pi/` and `test/`).
- Top-level imports only in `src/agent/`, `src/doors/`, `src/extensions/`, `src/worker/`, and `scripts/`: no `await import()`, `import("pkg").Type`, or dynamic type imports (in `src/client/`, dynamic imports are allowed only for code-splitting, with a comment).
- No `any` unless unavoidable.
- Erasable TypeScript only (`erasableSyntaxOnly`; scripts run with Node's type stripping): no parameter properties, `enum`, `namespace`, or `import =`. Use explicit fields assigned in the constructor.
- Use tagged unions (a discriminant field (`kind` or `type`) plus `switch`) instead of `"field" in x`, and end each new `switch` with an exhaustiveness check (`const _: never = value` in the `default` case) so a new variant fails to compile; existing switches get it when next touched. Existing `type` discriminants on wire or pi-ai shapes stay `type` (don't rename them). Reserve `in` for `unknown` values at trust boundaries, feature detection, or persisted/wire formats that a version bump would have to change (note it in a comment).
- Validate only at trust boundaries (`src/worker/`, `src/protocol.ts`, tool schemas, external responses, and stored data read back: socket attachments, `app_meta`, documents an older build wrote). Don't add redundant `typeof`/`instanceof`/`Array.isArray` checks on values TypeScript already guarantees.
- Never remove or downgrade code to silence type errors from an outdated dependency: upgrade the dependency instead, in its own PR. For `@earendil-works/*` that is a separate `pnpm upgrade:pi` PR with its ledger review, never part of a feature PR.
- Don't remove code that looks intentional (especially `pi-ledger` workarounds, startup guards, or Durable Object safety wrappers); leave it in place and flag it in the PR description and Plane issue for the owner to decide.
- Don't add ad-hoc backward-compatibility shims unless asked. During `alpha`, handle breaking persisted-data changes through the startup guard and a `**One-way:**` changeset warning (from `0.1.0-beta.1` onward, data must survive upgrades and pass fixture-DB tests: `test/fixtures.test.ts` restores every fixture in `test/fixtures/db/` on each `pnpm test`, and a release that changes stored data adds its own with `pnpm fixture:capture`).

## Pi Durable rules

- Pin every `@earendil-works/*` package to the same exact version. Upgrade only with `pnpm upgrade:pi`.
- Anything that works around Pi Durable or pi-ai, reads its internals, or deliberately differs from it gets a ledger entry plus `pi-ledger L<n>` comments on its code. Add an **Upstream link** as soon as one exists. `pnpm check` keeps the comments and the ledger in step.
- On an upgrade, close the entries upstream fixed and delete their code. Name ledger changes in the changeset's **Pi Durable** note.

## Versions and releases

- Versions are SemVer pre-releases only: `0.x.y-alpha.N`, then `-beta.N`. Never use "v1/v2" naming. Don't hand-edit version numbers; `pnpm bump` sets them and re-stamps `src/version.ts`.
- Every PR into `main` adds a changeset with **Added / Changed / Fixed / Pi Durable / Migration** notes. A release that older builds can't roll back past gets a `> [!WARNING]` line with `**One-way:**`.
- Merging to `main` deploys staging automatically. Production deploys only through the manual deploy workflow, when the owner asks. Every deploy backs up first.

## Git

- Branch from `main`, named after the Plane issue (`mipi-90-…`), or from `mdist` for an MDIST issue (`mdist-6-…`). Never push to `main` or `mdist`.
- For a documentation-only PR, review the rendered Markdown, check changed links and images, and inspect screenshots for private data. Skip `pnpm check` and `pnpm test` locally. This applies only when every change is prose, documentation images, or the accompanying empty changeset. Changes to agent instructions, executable examples, generated inputs, scripts, configuration, workflows or application code follow the full checks below.
- For every other PR, run `pnpm check` and the full `pnpm test`. Both must pass before opening the PR.
- For a small fix after review on a PR that requires full checks, don't wait for the full suite twice: run `pnpm check` and the test files the fix affects (`pnpm exec vitest --run test/foo.test.ts`, or `node --test test/foo.node.ts`), push, and let GitHub run the rest. A fix in shared code (`src/agent/`, `src/protocol.ts`, `vitest.config.ts`, `wrangler.jsonc`) needs a wider run: the tests of what uses it, or the full suite.
- For all PRs, report what you checked and call the PR ready only once GitHub is green.
- Commit messages say what changed and why. Mention the Plane issue (MIPI-91) in the PR title or body.
- Don't commit `.dev.vars`, `.wrangler/`, `dist/` or anything with a secret in it.

## Durable Object gotchas

- Durable Object classes: `MipiAgent` (the agent, `src/agent/agent-do.ts`) and, once MIPI-25 lands, `MipiSandbox` (the cloud sandbox's container, in `src/extensions/optional/cloudflare-sandbox/`; it never imports `@earendil-works/*`). Classes are declared under `exports` in `wrangler.jsonc`, never `migrations`; the two can't be mixed.
- Adding or removing a Durable Object class is one-way: a rollback can't cross it, so its changeset carries `**One-way:**`. Removing a class later needs a forward deploy that deletes its storage.
- An `env.<lane>.exports` block replaces the top-level `exports` for that lane. If a lane gets its own block, repeat `MipiAgent` in it, or the deploy tries to remove the lane's agent and its data. A PR that touches `exports` shows that lane's `wrangler deploy --dry-run` output in its description.
- A throw inside `blockConcurrencyWhile` resets the object. Use `#exclusive` in `agent-do.ts`.
- DO SQL forbids `total_changes()` and `PRAGMA schema_version`, and bookmarks advance on every call. Export uses a fingerprint instead.
- A Worker has no `process.env`: read bindings (ledger L1).
- Build for an environment with `CLOUDFLARE_ENV=staging`; the Vite plugin ignores `--env`.
