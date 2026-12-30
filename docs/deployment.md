# Deployment and operations

Where MiPi runs, how it deploys, and how to back up, restore and roll back. The setup guides for each way into MiPi are separate: [Cloudflare Access](cloudflare-access.md), [Telegram](telegram.md) and [the PiDu relay](relay.md).

## Lanes, deploys, and rollback

| Lane       | Worker         | How it deploys                                      |
| ---------- | -------------- | --------------------------------------------------- |
| local      | `pnpm dev`     | your machine                                        |
| staging    | `mipi-staging` | automatically after `check` passes on `main`        |
| production | `mipi`         | by hand: Actions → **deploy** → target `production` |

Each lane has its own Durable Object storage. Every deploy backs up the target's agent first (a 30-day workflow artifact); if the backup can't be taken (a wrong token, a failing Worker), the deploy stops. Only a lane with no agent yet (404) deploys without one.

Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `OPENCODE_API_KEY`, `MIPI_SPIKE_TOKEN` and `ADMIN_TOKEN` (24+ random characters) per lane in the GitHub Environments `staging` and `production`, which accept only `main` (a repository secret of the same name is the fallback, but any branch's workflow can read it, so keep none of these there), and `MIPI_VAULT_KEY` per lane for the vault ([below](#the-vault-key)). To rotate a lane's `ADMIN_TOKEN`, set the new one and put the old one in `ADMIN_TOKEN_PREVIOUS` for one deploy, then delete it.

- **The vault key.** Each lane has its own `MIPI_VAULT_KEY`; see [The vault key](#the-vault-key).

- **Startup guard.** Before Pi Durable opens the stored data, the agent checks the stored schema and task versions. Data from a newer build is refused with a 503 that names both versions; nothing runs, nothing is corrupted.

- **Rolling back:** Actions → **rollback** (target, release tag). It refuses to cross a one-way release unless forced. It also counts `main`'s unreleased one-way changesets when the lane reports `main`'s version, since staging runs `main` and a production deploy by hand can too, so rolling back to that version's own tag is refused as well. After a version bump it checks the release immediately after the deployed version too, since that release collected the changesets. A lane still on the clean release tag gets a needless refusal then: roll back with **force**. After a one-way release, the old build refuses the newer data until you restore a backup taken before the upgrade: Actions → **restore** (the deploy run's ID and the backup's version). `restore` can also roll storage back to a point-in-time bookmark from the agent's status.
- **Admin API** (`/api/admin/*`, Access service token when enabled, otherwise `Authorization: Bearer $ADMIN_TOKEN`): status, paged export, restore. `node scripts/deploy.ts` wraps it. Only the startup guard really protects the data: a rollback from the Cloudflare dashboard or `wrangler rollback` skips the workflow's one-way check, but never the guard.

## The cloud browser's image

Only staging has the cloud browser's container, so production deploys skip all of this. Its image (Chromium and fonts, `src/extensions/optional/cloudflare-sandbox/image/`) is stored in Cloudflare's registry as `mipi-staging-mipisandbox-browser`, which counts toward the account's 50 GB. [`scripts/sandbox-image.ts`](../scripts/sandbox-image.ts) manages it (MIPI-232):

- **Stored once per change.** Each copy is tagged `h-<hash of the image's files>-<UTC time>`. A deploy whose files match a stored copy uses that copy by its digest, with no build and no upload. Only changed files are built and uploaded. `wrangler.jsonc` still names the Dockerfile; the script changes only the built config in `dist/`.
- **Rebuilt weekly.** Unchanged files would never bring Chromium's security updates, so the **deploy** workflow rebuilds the image on Sundays at 10:17 UTC, smoke-tests it, uploads it, and deploys it with the newest `main` commit whose `check` passed. Like a merge, that replaces a rolled-back staging. If the rebuild fails, staging stays as it is. To rebuild by hand: Actions → **deploy** → target `staging`, tick **Rebuild the cloud browser image**. Do that too if a Sunday run shows as canceled: GitHub keeps only one deploy waiting, and a newer one takes its place.
- **Cleaned up after each healthy deploy.** The deployed copy and the newest others stay, five in all. A failed cleanup is a warning, and the next deploy tries again. Copies tagged `wrangler-…`, from before this script, are never deleted by it. A rollback from the Cloudflare dashboard may not work once that version's image is gone; use the **rollback** workflow, which finds or builds the release's own image.
- **Time limits.** Looking up a copy may take 1 minute, a build 5, the smoke test 5, an upload 10 and `wrangler deploy` 10. A step that runs over fails the deploy with an error that names it. Run the workflow again once Cloudflare is faster.

To see what is stored: `pnpm exec wrangler containers images list`.

## The vault key

The vault (COD-255, [plan](vault-plan.md)) keeps bot secrets encrypted in the agent's own storage. Each lane's
`MIPI_VAULT_KEY` wraps that lane's data key, which encrypts the secrets. The key is a Worker secret, never in the
database, so a backup holds no usable secret without it. Staging and production must have **different** keys: a
production backup restored to staging can't open production's bot secrets, which is intended.

**Set it up** (once per lane):

1. Make a key: `node -e "console.log(crypto.randomBytes(32).toString('base64'))"`. It is 32 random bytes, base64.
2. GitHub → the MiPi repo → **Settings** → **Environments** → **staging** → **Add environment secret**, name
   `MIPI_VAULT_KEY`, paste the key.
3. The same in **production**, with a different key.
4. Staging deploys on the next merge to `main`; production when you run the deploy workflow.

**Rotate it:** set the new key as `MIPI_VAULT_KEY` and the old one as `MIPI_VAULT_KEY_PREVIOUS`, deploy, then delete
`MIPI_VAULT_KEY_PREVIOUS`. On open the agent rewraps the data key with the new key; no secret is re-encrypted.

**How it fails:**

- The deploy always writes both names, an unset one as `off` (`--secrets-file` only adds, so a deleted secret would
  otherwise stay live in Cloudflare). `off` is never a key.
- Before the backup and `wrangler deploy`, `node scripts/deploy.ts vault-check` reads the running agent's admin status
  and refuses the deploy when the lane has bot secrets or provider keys and this deploy's `MIPI_VAULT_KEY` is missing, isn't a 32-byte
  base64 key, or matches neither the stored key's fingerprint nor `MIPI_VAULT_KEY_PREVIOUS`. A lane with no bot secrets or provider keys
  deploys with or without a key.
- If the running agent still has no key or the wrong one (set by hand in Cloudflare, say), the vault alone is locked:
  the admin status shows `vault.state: "locked"` with the reason, every secret call refuses with it, and chat, Telegram
  and reminders keep working. With no bot secrets or provider keys stored, a new key simply replaces the data key.

The admin status's `vault` holds the lock state and reason, the stored key's fingerprint (a hash, never the key) and
row counts per tier. It never holds a key, a value or a secret's name.

## Bitwarden (optional)

A site login can also take its username and password from a Bitwarden **Password Manager** login item (MIPI-112,
[using it](vault.md#keep-a-login-in-bitwarden-password-manager)). MiPi stores only the item's UUID and reads the
item fresh at each sign-in. The same connection supplies secrets from **Secure notes** (MIPI-125,
[using it](vault.md#keep-a-secret-in-bitwarden-password-manager)). It is optional and **off** until you turn it on in **Settings → Vault** (MIPI-114). You
connect it in the web app, not in GitHub: no secret, no script, no redeploy. Until then, nothing else changes. You don't
need it for logins at all: MiPi's own vault keeps a username and password too.

Password Manager has no machine accounts: a personal API key reads the **whole** account it belongs to. So MiPi uses a
**dedicated Bitwarden account** that can see only one shared collection, never your own account.

**Set it up** (once per lane):

1. Make a new Bitwarden account for MiPi only (an email alias works). Verify its email.
2. In your own account, open the **Admin Console** of an organization you own (a free organization is enough) →
   **Collections** → **New collection**, for example `MiPi`.
3. **Members** → **Invite member**: the MiPi account, role **User**, access to the `MiPi` collection only, permission
   **Can view** (not "Can view, except passwords", which hides the passwords MiPi needs). Accept the invite as the MiPi
   account, then back in **Members**, **Confirm** it.
4. Move or copy only the logins MiPi should use into the `MiPi` collection. Each needs the site's address in its
   **Website** field (MiPi signs in only to a site the item names), and **Master password re-prompt** off. For an API
   key or token, add a **Secure note** holding only that value, on one line.
5. As the MiPi account: **Settings** → **Security** → **Keys** → **View API key**. Keep the `client_id` and
   `client_secret` at hand.
6. In MiPi's web app: **Settings** → **Vault** → **Optional sources** → turn on **Bitwarden**.
7. On the same page, the **Bitwarden** card → **Connect**. Enter the MiPi account's email, master
   password, `client_id` and `client_secret`, then **Connect**.

Your browser turns the master password into the account's master key itself (PBKDF2, or Argon2id in a few seconds), so
the password never leaves the tab. MiPi checks the key and API key against Bitwarden, then keeps the resulting
credential encrypted under the lane's vault key, like a provider API key. A wrong password or API key is refused on the
spot and nothing is stored.

For the EU cloud or a self-hosted server, set the lane's Environment variables `BITWARDEN_IDENTITY_URL` and
`BITWARDEN_API_URL`. For the EU cloud, use `https://identity.bitwarden.eu` and `https://api.bitwarden.eu`.
For a self-hosted server, use its `/identity` and `/api` base URLs. Without overrides, MiPi uses the US cloud.

**How it fails:**

- Before you connect, or after **Disconnect**, every login and secret that names it refuses with "isn't connected yet".
- An unusable URL setting never stops the agent: Connect and every Bitwarden login and secret refuse with that reason, and the
  vault logs `vault.provider_failed` in Diagnostics.
- Rotating the MiPi account's API key, or changing its master password with **Rotate account encryption key** ticked,
  makes the stored credential stop working: **Reconnect** in the Vault. A plain master password change keeps it.
- MiPi keeps the login (a one-hour bearer token and the account's keys) in memory only. Usernames and passwords are
  never cached; each sign-in reads the item again, so a password changed in Bitwarden is used on the next sign-in.
- The stored credential can read everything the MiPi account can. Keep that account's access to the one collection.
  An export carries it encrypted, like the vault's other rows.
- **Disconnect** deletes the stored credential and drops the login from memory, but it doesn't revoke anything at
  Bitwarden, and the backups taken before each deploy still hold the credential, encrypted under the lane key. The
  credential is the account's API key and user key, which a plain master password change keeps. To cut MiPi off for
  good, also rotate the MiPi account's API key in Bitwarden (**Settings → Security → Keys → Rotate API key**), and if
  you think a backup and its lane key have leaked, change its master password with **Rotate account encryption key**
  ticked.

## Web search (optional)

`web_search` (MIPI-145) uses whichever of Exa, Tavily, TinyFish and a self-hosted SearXNG the lane configures, with
failover between them. Its Environment secrets are `EXA_API_KEY`, `TAVILY_API_KEY`, `TINYFISH_API_KEY` and
`SEARXNG_API_KEY`, and its variables `SEARXNG_URL` and `WEB_SEARCH_PROVIDERS`. With none set, the tool refuses with a
setup message. Setup and failover are in [Web search](web-search.md).

## Notifications (optional)

Web Push (MIPI-134) alerts the owner's devices while MiPi isn't on screen. Its Environment secret is `VAPID_PRIVATE_KEY`,
and its variables `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT`: all three or none, a pair per lane from `pnpm vapid:keys`.
Setup is in [Notifications](web-push.md).

## Spend cap, pause and usage

MiPi estimates what it spends from each conversation's recorded usage, at pi-ai's list prices, whatever the provider bills. A model you added by hand uses the price you typed, else its provider's catalog price; with neither, Usage says "No price" and the spend cap doesn't count it. The web app and the admin status (`usage`) show today's estimate beside each provider's own figures where MiPi can read them, with all-time usage by model and tool for the lane; Telegram `/usage` points to the web app's Settings → Usage.

| Setting                | Where                                              | What it does                                                                                                                                                                                                                                                                                                            |
| ---------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MIPI_DAILY_SPEND_CAP` | `wrangler.jsonc` (`1`), or an Environment variable | Dollars per day in your time zone (Settings → General) for work nobody asked for at that moment: reminders, the memory pass, model-written titles. At the cap they wait until midnight, a one-time Telegram reminder goes out as plain text, and one notice says so. Your own messages still go through. `off`: no cap. |
| `MIPI_DAILY_RUN_CAP`   | `wrangler.jsonc` (`100`)                           | Model rounds per day in your time zone (Settings → General) for bot work: each model step of work one bot hands another counts as one, and so does reading its answer. `0` pauses bot work. Reminders and your own chat never count and are never held by it.                                                           |
| `MIPI_PAUSED`          | `wrangler.jsonc` (`0`), or an Environment variable | `1` holds every model call. The web and Telegram answer "MiPi is paused", the relay answers 503 `Paused`, and reminders are held as at the cap. Anything other than on or off pauses.                                                                                                                                   |
| `OPENCODE_USAGE_KEY`   | Environment secret, optional                       | An OpenCode key with usage permission, when the model key has none. Without any key, the readout shows MiPi's estimate only.                                                                                                                                                                                            |
| `OPENCODE_ORG_ID`      | Environment variable, optional                     | The OpenCode workspace id, if Go's usage endpoint asks for one.                                                                                                                                                                                                                                                         |

To pause a lane: GitHub → **Settings → Environments →** the lane **→ Add variable** `MIPI_PAUSED` = `1`, then Actions → **deploy** for that lane. To resume, set it to `0` (or delete it) and deploy again. Setting a variable in the Cloudflare dashboard works too, but the next deploy replaces it. The run cap (`MIPI_DAILY_RUN_CAP`) still applies to bot work beside the spend cap. For reminders, the pause and the spend cap are the only daily limits.

`MIPI_DAILY_RUN_CAP` and `MIPI_DAILY_SPEND_CAP` are the lane's starting defaults. You can change either cap in the web app, in **Settings → Usage → Daily caps**, with no deploy: your own value then stands over restarts, deploys and midnight until you choose **Reset to default**, and **No cap** turns the spend cap off. It is stored with the agent's data, so each lane has its own and a backup carries it. While you have your own value, changing the variable does nothing on that lane.

A raised cap applies at once: new work starts, and bot replies the cap held are delivered. Two things it can't bring back: a run the cap already ended stays ended, and a one-time reminder already put off until midnight still waits for midnight.

### OpenCode Go usage endpoint

MiPi requests `GET https://opencode.ai/zen/go/v1/usage` with a five-second timeout and `Accept: application/json`. The bearer token comes from `OPENCODE_USAGE_KEY` when set, otherwise from the OpenCode Go key saved in the Vault, and otherwise from `OPENCODE_API_KEY`: the same order inference uses. Saving or removing the Vault key makes the next readout read again. If `OPENCODE_ORG_ID` is set, MiPi sends it as `x-opencode-org-id`. Empty values and `off` count as unset. The implementation is in [the Go usage reader](../src/extensions/optional/opencode-go/usage.ts).

The response has a `usage` object with `rolling`, `weekly`, and `monthly` windows. Each window has `status` (`ok` or `rate-limited`), numeric `percent`, and a date string in `resetsAt`. A 401 means the key lacks usage permission. A 403 means the key has no Go plan. Those responses, other HTTP failures, timeouts, and invalid responses make the provider readout unavailable. MiPi still shows its own spend estimate and chat continues. Admin status reads cached provider figures without making a provider call.

Run [`spike-probe.yml`](../.github/workflows/spike-probe.yml) manually from `main` (it uses the `production` Environment) to check the live endpoint URLs and response shape from outside the Worker.

## Diagnostic events

The agent keeps its last 1,000 diagnostic events (hops, holds and faults, never message text) in its own SQLite, outside backups. Debug events have their own 200 of those rows, so frequent ones can't push out warnings and errors. Approval cards (`approval.requested`) keep another 500 rows of their own. Read them with the admin credentials:

```
GET /api/admin/events?after=<id>&source=<source>&level=warn,error&limit=<1-500>
```

Every parameter is optional; `limit` defaults to 100. The answer is `{ events, health }`, oldest event first. It works whatever the agent's state, refused or in maintenance included, and writes nothing. A request the Worker refuses before it reaches the agent (a wrong webhook secret, relay token or admin token, a cross-site WebSocket) is never stored. It goes to Cloudflare's logs as a `"source":"worker"` event.

Each approval card shown is one `approval.requested` event with `source=gate`. Its `detail` says which tool asked (`tool`) and why (`reason`), and for a plug call also the plug (`service`) and its tool (`serviceTool`). It never holds the call's arguments, the card's words or an address. A few of the reasons:

- `private-data`: the chat holds private data.
- `outside-content`: the bot read outside content: in this turn on your own turns and reminders, or anywhere in the chat on a turn from the relay or another bot.
- `always-asks`: the tool asks every time.
- `no-grant`: a computer has no time allowed yet.
- `browser-off`: the browser has to be turned on first.
- `vault-…`: the Vault's own reason, such as `vault-first-use`.
- `tool-ask-first`: a plug's tool is set to Ask first.

To count cards, start at `after=0&source=gate&limit=500`, then set `after` to the last event's `id` and repeat until nothing comes back. Without `after`, a read returns only the newest events.

## Scheduled checks

- [`deploy.yml`](../.github/workflows/deploy.yml) rebuilds the cloud browser's image on Sundays at 10:17 UTC and deploys staging with it ([above](#the-cloud-browsers-image)).
- [`heartbeat.yml`](../.github/workflows/heartbeat.yml) checks both deployed lanes daily at 14:17 UTC. It flags recent lost alarms, unhealthy agent state, and overdue schedules without a hold. When a check fails, the report also lists the agent's last 10 warnings and errors from the diagnostic log. If those can't be read, the report says so in one line and the check still fails for its own reason.
- [`evals.yml`](../.github/workflows/evals.yml) checks proactive replies against OpenCode Go on Mondays at 15:17 UTC using staging credentials and mocked fetch results. Started by hand with **asking**, it runs `pnpm eval:asking` instead: whether a bot asks, goes ahead and stops when it should (`evals/asking/`, made-up tools and data). Run that when a bot's model changes. **plans** runs `pnpm eval:plans`: whether a bot plans a longer job before it starts and leaves short ones alone (`evals/plans/`, with MiPi's whole prompt and every tool). Run that when a bot's model or the planning instructions change.
- [`canary.yml`](../.github/workflows/canary.yml) exercises the latest Pi Durable release on Mondays at 16:17 UTC. It runs the upgrade, checks, and tests in the runner. If a candidate fails, it creates or updates one open GitHub issue for that version. Use **Run workflow** to check a specific version or leave the input blank to check npm's latest. A version that isn't published on npm stops the run before the upgrade and opens no issue.

## Upgrading Pi Durable

A canary failure issue or an `@earendil-works/*` Dependabot PR can prompt an upgrade. Close the Dependabot signal PR and use the upgrade script so the pins, lockfile, workspace release-age exceptions, and version stamp move together.

1. Create a dedicated branch from `main` and run `pnpm upgrade:pi <version>`. Read the upstream changes and open ledger entries it prints.
2. Fix changed imports or APIs through `src/agent/pi/`. Start with [the Pi contract test](../test/contract.test.ts), which exercises the exports MiPi relies on. Run `pnpm check` and `pnpm test`.
3. Update [the Pi Durable ledger](pi-durable-ledger.md). Close entries fixed upstream and remove their workaround code. Add any new entries and mark their code with `pi-ledger L<n>` comments.
4. Run `pnpm changeset` and add **Pi Durable** and **Migration** notes. Name any ledger changes. If older builds cannot open data written by the upgrade, put `**One-way:**` in a `> [!WARNING]` alert. If the release changes stored data, run `pnpm fixture:capture` after `pnpm bump` and commit the fixture with the release.
5. Open a PR. Once the owner merges it, staging deploys automatically. Use staging for a day before the owner runs the manual **deploy** workflow for production. The workflow backs up the lane first.

If the upgrade regresses, follow the [rollback and restore order](#lanes-deploys-and-rollback). A rollback across a one-way release needs a backup from before the upgrade.
