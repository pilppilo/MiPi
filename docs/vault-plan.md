# MiPi Vault: plan and design

**One Vault, optional external sources.** MiPi's Vault lives in Settings → Vault and works on its own. External password managers are optional plug-ins, off by default, with one toggle and one connection per provider. All credentials use the same core Vault policy, approval, scrubbing and `fetchWithSecret` path. The model and tools see the same interface for every source. Never add a second Vault, split one provider across multiple toggles, or duplicate credential delivery.

> [!NOTE]
> Linear is the source of truth for the vault: the parent issue COD-254 and its issues COD-255 to COD-261. This file is
> the design they share, kept in the repo and updated in the same PR as each issue's code. Where the two disagree,
> Linear and the code win, and this file is fixed. The end-user guide is [Using the Vault](vault.md).

**Status:** MIPI-123 retires Tier A writes and the separate Vault space. Settings → Vault has a one-time migration for
browser-encrypted personal items left by COD-258.

## What the vault is

The vault keeps personal items, bot secrets and model provider API keys.

|                              | Personal items                                                                 | Bot secrets                                                           |
| ---------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| Examples                     | Logins, payment cards, contact details, notes                                  | API keys and tokens, such as a GitHub token                           |
| Who can read the value       | Only you, in your browser, after you unlock the vault. Names are encrypted too | Nobody reads it. MiPi's server attaches it to requests you allowed    |
| Can the assistant use it?    | Never                                                                          | Only on the sites you list. Reading can be allowed; changes ask first |
| If you forget the passphrase | Your recovery key opens it. Without either, the items are gone                 | Not affected                                                          |
| Where you manage it          | Settings → Vault, during the one-time migration                                | Settings → Vault                                                      |

Day to day:

- **You add and change secrets only in the web app**, never by typing them into a chat or Telegram: a secret typed
  into Telegram would sit on Telegram's servers. When the assistant needs a secret you haven't added, the web app shows
  a card where you paste it and check its rules, then choose Save & continue, Save locked, or Deny.
- **The assistant sees names, never values.** It knows you have "GitHub token, for api.github.com". It never sees the
  token in any chat, summary, log or backup.
- **Each bot secret works only on the sites you list**, and is refused anywhere else before it is decrypted. It also
  names which of your bots may use it: none by default. A cobot (a worker a bot made) shares its bot's access; your
  side chats have none (MIPI-136).
- **You can ask for a yes every time.** For each bot secret: never usable, ask each time, or allowed for reading.
  Anything that changes data on the other site always asks. Even an allowed read asks when the request came from
  someone other than you (the relay, another bot), from a reminder, or while the chat can still see a web page or a
  secret's response the assistant read earlier (until a fresh chat, MIPI-122).
- **Every use is recorded:** when, by which tool and conversation, for which site, and whether it was allowed.
- **Backups stay safe.** Backups contain only encrypted secrets. The key to bot secrets is kept apart from your data,
  and only you hold the key to your personal items.

## Security promises

Seven rules hold in every phase; a change that breaks one is a review finding. Taking a secret's value is blocked
everywhere. Misusing a bot secret on an allowed site is limited, not blocked.

1. **No value in model context.** Nothing the model reads holds a value: system sections, messages, tool arguments,
   tool results, errors, compaction summaries, the diagnostic log. The model sees a handle (`sec_…`) and safe metadata.
2. **No tool returns a value.** There is no `get_secret`. A bot secret is used only inside `fetchWithSecret`, which
   attaches it to a request and returns the scrubbed response.
3. **Every bot secret names its hosts, methods, paths and bots.** Nothing is valid for every host. A request outside
   the rules is refused before the value is decrypted.
4. **The server never holds a personal item's key.** Personal items are encrypted and decrypted in the browser.
5. **Ciphertext only, everywhere it is stored.** Plaintext never appears in exports, fixtures or the diagnostic log.
   The bot-secret key lives in GitHub Environment secrets, never in the database.
6. **Code in a sandbox never sees a value.** A future sandbox gets a placeholder, and the proxy outside it swaps in the
   value on the way out.
7. **Fail closed.** A missing key, a bad record, an unknown provider or a host mismatch refuses with a clear message.
   It never falls back to plaintext or to a wider rule.

| Threat                                                 | Covered?                                                                  | How                                                                                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prompt injection tries to read a secret                | Yes                                                                       | Rules 1 and 2: there is nothing to read                                                                                                                             |
| Prompt injection sends a secret to another site        | Yes                                                                       | Rule 3: host and port checked before decrypting. Redirects are followed by hand and checked on every hop                                                            |
| Prompt injection misuses a secret on an allowed site   | Partly                                                                    | Method and path rules on segment boundaries, least-privilege tokens. Every change goes through `secret_request`, which always asks. Reads ask in untrusted runs too |
| An API echoes the secret back                          | Mostly                                                                    | The scrubber replaces the value and its encoded forms. An API asked to transform it differently can beat this, so it is never relied on alone                       |
| Another website makes your signed-in browser change it | Yes                                                                       | Changing vault routes check the request comes from MiPi's own page (`Origin`, `Sec-Fetch-Site`) and take JSON only on POST, PUT and PATCH. No response is cached    |
| A leaked export, backup or fixture                     | Yes                                                                       | Rule 5                                                                                                                                                              |
| Someone reaches the vault routes without signing in    | Yes                                                                       | The Cloudflare Access check every web route uses (`src/worker/auth.ts`)                                                                                             |
| Code running in MiPi's Worker is compromised           | Bot secrets: no. Personal items: yes, unless it also serves bad page code | The Worker holds the bot-secret key. It never holds a personal-item key, but it serves the page that does (see Tier A)                                              |
| Cloudflare itself                                      | No                                                                        | MiPi runs on Cloudflare; this is the accepted trust base                                                                                                            |

## Where it fits in MiPi

The vault is a core connector plus one built-in extension. Providers are optional extensions, and the web door only
manages items, following the tiers in [`AGENTS.md`](../AGENTS.md).

- **Why core.** Extensions can't import each other, and tools in several extensions need `fetchWithSecret`, so the
  vault is a connector, like providers and approvals. It names no extension, door or provider.
- **Why the tools are an extension.** `vault_list`, `secret_get` and `secret_request` are a feature: they go in
  `src/extensions/builtin/vault/` plus one line in `builtins.ts`, and reach a conversation only once `profiles.ts`
  names them.
- **Why the web door.** Managing items is a screen, not agent behaviour, and a secret typed in Telegram would sit on
  Telegram's servers. This is a deliberate difference between doors.

Telegram and the relay have no vault screens.

## Tier A: retired personal vault (COD-258, MIPI-123)

The existing ciphertext still opens in the browser using the old passphrase or recovery key. The setup, key update,
and item create and edit routes are retired. An eligible login is re-encrypted with the lane key during a move and
written back to the same row in one SQLite update, so retrying after an interrupted response cannot add a duplicate.
Other readable items can be downloaded as JSON. The key cleanup route refuses while any personal row remains.

- The passphrase goes through Web Crypto PBKDF2-HMAC-SHA-256 with 600,000 iterations to make a wrapping key.
  The parameters are stored with the vault so they can be raised later. The Argon2id candidates hash-wasm and
  argon2-browser have compatible MIT licenses. The published WASM artifacts' provenance was not established for
  this release, so COD-258 uses the Web Crypto fallback.
- A random 256-bit vault key encrypts every item (AES-256-GCM, a fresh 96-bit IV per write, the item id as AAD). The
  server stores it only wrapped by the passphrase key, and a second copy wrapped by a recovery key.
- The recovery key is shown once at setup. MiPi can't recover the vault without it.
- After unlocking, the vault key stays in the tab's memory only, never in `localStorage`, and locks after an idle time.
- **What the server stores per item:** id, category, timestamps and the ciphertext. The name and hint are encrypted with
  the item (`name`, `hint` and `policy` are `NULL` on personal rows). The browser decrypts them for the migration.
- **Where the code goes.** The crypto is in `src/lib/vault-crypto.ts` and takes `SubtleCrypto` as a parameter.
  Unlock state lives in the web view layer. Core stores and serves only opaque personal vault rows.

**Limits, stated plainly**

- The same Worker serves the page's JavaScript, so a compromised Worker could serve code that captures your
  passphrase. Subresource Integrity can't stop that, because the Worker serves both the page and its hashes. A separate
  static deploy for the Vault UI would close it, and is deferred (see Decisions).
- A strict Content Security Policy still limits injected script. It is set on the SPA's `index.html` response and tested
  against Vite's production build. The Web Crypto implementation needs no WebAssembly or script evaluation permission.
- Categories `payment`, `login` and `contact` are personal only, in code (`PERSONAL_ONLY_CATEGORIES`). No setting lets
  the assistant use them.

## Tier B: bot secrets, used only through fetchWithSecret (COD-255)

A bot secret is decrypted in memory for one request, inside core, after every policy check has passed. Its value
leaves that function only in the outgoing request's header.

**Each secret's policy** (plaintext metadata, owner-edited in Settings → Vault; `src/agent/vault-policy.ts`)

- `botAccess`: `none` | `first-use` | `approve` | `auto`. `first-use` (MIPI-116, the default for new items) asks the
  first time on each host; approving that read stores the host in `approvedHosts`, and later clean `GET`/`HEAD` reads
  there go ahead. `approve` asks every time. `auto` covers reads (`secret_get`) only; `secret_request` always asks.
- `approvedHosts`: hosts the owner approved under `first-use`, kept apart from `hosts`. Only an approved first-use read
  or a missing-secret Save & continue adds one; an owner edit can only remove entries (`keptApprovals`).
- `bots`: the conversation ids of the bots that may use it (MiPi, purpose bots), default `[]`. Ids, never names, so
  renaming or archiving a bot never breaks or hands over a grant. A cobot uses its bot's id (`meta.bot`); a side chat
  (`chat`, MIPI-136), a plain chat from before bots, a fork and a subagent match none (`resolveBotId`).
- `hosts`: exact hostnames, normalized like `normalHost`. A secret may list none (MIPI-116): it then works on any
  allowed host but must use `first-use` or `approve`, never `auto`, and a login must name its site. Each call binds
  the value to that call's host, so a redirect to another host drops it. `https` only, on port 443 unless the policy names one other
  `port`. IP literals, local names and MiPi's own hosts are refused by `refusedUrl`, which moved from `web_fetch` into
  core (`src/agent/outbound.ts`) so both share it.
- `methods`: such as `GET` only, or `GET, POST`.
- `paths`: optional path prefixes matched on whole segments: `/repos/pilppilo` matches `/repos/pilppilo/mipi`, never
  `/repos/pilppilo-other`.
- `inject`: a header name plus a template with `{}` once, such as `Authorization: Bearer {}`. Never the URL. The model
  can't set that header, nor `Authorization`, `Cookie`, `Host`, `Proxy-Authorization` or the connection's own headers.
- `expiresAt`: optional. An expired secret is refused.
- Saving refuses a value shorter than 8 characters, so scrubbing it can never mangle ordinary text, and a category
  that is personal only. A site login's password is the exception (MIPI-109): any non-empty value. The scrubber
  replaces a form shorter than 8 characters only where no letter, digit or underscore touches it. The refusal names
  the rule (empty, or shorter than 8 characters), never the value or its length.

**fetchWithSecret, step by step** (`Vault.fetchWithSecret` in `src/agent/vault.ts`)

1. Refuse when the vault is locked (with its reason), the id is unknown, the row is personal or doesn't read back,
   `botAccess` is `none`, the calling bot's id isn't in `bots`, the secret has expired, or its provider isn't installed.
2. Check the request, all before decrypting: refuse an address with an ASCII control character or a space anywhere
   (`URL` drops tabs and newlines and trims spaces before it resolves dot segments, so `/a/.\t./b` would become `/b`);
   refuse a raw path with a `.` or `..` segment, a backslash, or an encoded separator or dot (`%2f`, `%5c`, `%2e`, any
   case), as written and after parsing; check host, port, method (and that
   it fits the tool: reads for `secret_get`, changes for `secret_request`) and path; refuse any header the model may
   not set, and a body on a read.
3. Decide whether to ask (`askDecision`). A change always asks. A read asks under `approve`, under `first-use` on a host
   not in `approvedHosts`, and under `auto` or `first-use` too when
   the run touched an untrusted tool, any input of the turn has authority other than `owner` (the relay, a bot hop), or
   any input is automated (a reminder). `askFacts` reads these in the tool's commit.
4. The tool parks on an ask and runs the same policy checks again after approval. The card shows the secret's name,
   HTTP method, host and path. The name lookup reads only metadata. A denial or timeout is recorded with `recordDenied`.
5. Decrypt with AES-256-GCM under the lane's data key. The AAD binds the row id, tier, provider and key version, so
   ciphertext can't move between rows, tiers or providers. For another provider, the decrypted text is its reference,
   resolved at send time within the request deadline. The value goes into the header template as is: `$&` or `$$` in a
   value are never read as replacement patterns.
6. Send with `redirect: "manual"`. Only `GET` and `HEAD` follow redirects; a change gets the redirect back unfollowed.
   Every hop is checked again, its `Location` as written too, and a hop to another host drops the secret and fails. The redirect limit, deadline and
   body cap are `web_fetch`'s.
7. Scrub the body, response headers, URL and any error text: the value and its encoded forms (JSON-escaped,
   percent-encoded in any case, base64 and base64url, padded or not) become `[REDACTED:<id>]`. `Set-Cookie` is dropped.
8. Write an audit row: secret id, calling conversation, tool, method, host, path (never the query), decision
   (`allowed`, `approved`, `refused`, `denied`), status or reason, time.

**Rules that come from MiPi's code**

- **Two tools, because replay is fixed per tool** (Pi Durable 1.6.1 `ToolRegistration.replay`): `secret_get` handles
  `GET` and `HEAD` with `replay: "safe"` and is the only tool `auto` applies to. `secret_request` handles every other
  method, with `replay: "unsafe"`, `writesOutside: true` and a `self` approval.
- **Inject in `execute()`** (ledger L14). Vault approval cards describe the original tool call and omit raw arguments,
  including the URL query, headers and body.
- **Scrub inside `execute()`, errors included**, so Pi Durable only ever stores clean results. No ledger entry.
- **Responses are untrusted.** Both request tools are declared in `untrustedTools` and fence their responses.
  A request checks other untrusted calls in its turn. `vault_list` returns owner-written metadata.

## Site logins (MIPI-106, Vault 8)

A bot secret can be a **site login**: its value is a password, and its policy carries a `login` (`SiteLogin` in
`src/lib/vault.ts`) that describes the site's login form generically. No site is named in code: no recipes, no APIs.

- **The login:** an optional page to load first (for cookies and a CSRF token), the form's address, the username and
  password field names, optional fixed fields, an optional CSRF rule (`from` a cookie or a hidden input on the login
  page, so it needs one; `to` a field or a header), and an optional session cookie as the success check. A login is
  for exactly one host, since the session's cookies keep no Domain or Path. Every address is an https URL on that host
  and port, at any path (`checkLogin` in `vault-policy.ts`); the paths rule still applies to the bot's own requests.
  Its category is `site-login`: `login` stays personal only.
- **Stored so older builds refuse it:** a login's `inject` is `Cookie: [site login session]`, with no `{}`. The
  session goes in `Cookie` as it stands, never through the template, and a build from before site logins reads the
  policy as invalid instead of sending the password as a cookie. A saved login stays a login and a header secret never
  becomes one, checked by the vault on every policy write, not only in the form.
- **Signing in** (`src/agent/vault-login.ts`): only after every policy check and any approval, inside
  `fetchWithSecret`, like decrypting a header secret's value, within the request deadline. Every hop of the login page
  is checked by the same URL rules. A redirect to another public HTTPS host returns the browser route without being
  followed. The login page itself must answer below 400
  and hold a `<form>` with a password field (`type=password`, or the configured name): a 404 or 410, or a page with no
  such form, refuses with the browser route before any POST (the GET probe, MIPI-118), so a site never sees a failed
  sign-in it could lock the account for. The form's answer is judged in this order: a
  CAPTCHA, a bot challenge (`cf-mitigated`, or a 403 "just a moment"), or a one-time-code field refuses and points to
  Vault 9; a status of 400 or more refuses; a redirect back to the login page refuses. Only then is it a sign-in: the
  form itself set the named session cookie, live, or with none named, set at least one live cookie. Words about 2FA
  only explain a failed sign-in. No refusal holds the password or a cookie value.
- **The session:** cookies in memory only, per secret (`LoginSessions`), lost on restart, and dropped when the secret
  is edited or deleted. It is kept with a hash of the login settings and the password as resolved for the call (a
  password rotated in Bitwarden signs in again). `Set-Cookie` on every response updates it, and each hop sends it as it
  stands. A redirect to the login page, a 401, or a read's 403 ends it: MiPi signs in once more and retries. A change
  answered 403 is returned as it is and never resent. After a fresh sign-in (a cold start or the retry), a 401 or 403 is the
  site's answer and is returned as it is, and a redirect to the login page fails at once with a clear reason.
- **Scrubbing:** the response is cleaned of the password and of every cookie value the session has seen, rotated or
  cleared ones included (the last 256, 8 characters or more as for any secret); `Set-Cookie` is never shown.
- **Browser logins and site sign-in memory (MIPI-118, before the spike):** a `site-login` may be a browser login
  (`login.mode: "browser"`): no password (its stored value is empty), form action or field names, the same policy,
  list, audit and secret ID. Older builds refuse it (no `action`), and an edit never turns a form login into one or
  back. With no browser built yet, a use refuses with the browser route before any card. `app_site_signin` keeps, per
  host, the method confirmed by a successful read, the login page, approved sign-in provider hosts and `needsOwner`.
  It holds no secret and is exported. Form sign-ins record their method after the Vault read succeeds. A refusal that
  points to the browser does not write a successful browser method.
  `app_browser_meter` (per UTC month, exported) tracks the browser's container hours (`browser-meter.ts`). The cookie
  sign-in's `app_browser_sessions` was never used and is gone (MIPI-118 PR 3d); a table an older build made stays out
  of exports.
- **Not covered:** sites that need JavaScript, a CAPTCHA or 2FA (the browser route, Vault 9); a login's own POST is
  part of the one approved or allowed use, not a separate approval; no editor for fixed fields yet (a saved login
  keeps its own); the "secret needed" card can't ask for a site login yet.

## Model provider keys (COD-271)

The `provider` tier stores one key per model provider under the lane data key. AES-256-GCM binds the ciphertext to
its row ID, tier, provider ID and key version. MiPi resolves the key for inference (in the model seam), the live model list and the OpenCode Go
usage readout, with Worker bindings as a fallback when the Vault is locked or has no key for that provider. Model
options include only the credential source.

The owner saves or replaces a key with a JSON `PUT` and removes it with a bodyless `DELETE`, which also works on a
locked Vault for recovery. A custom provider's key is cleared before a change to its endpoint is committed, and when
the provider is deleted. The connection test uses the current credential and returns status only. Bot tools and the bot and Personal Vault item APIs have no access to provider items.

`PUT /api/vault/providers/:id/key` accepts an optional `expectedBaseUrl`. A string must match the
saved Base URL, and `null` requires that no Base URL is configured. The agent checks the endpoint
under the same lock as the key write and rejects a mismatch before saving. Callers that omit the
field skip the check.

It also accepts an optional `expectedProvider`: the full provider setting the caller expects, or `null` for no
saved setting. The agent compares it with the saved setting under the same lock and refuses a mismatch with
`PROVIDER_SETTINGS_CHANGED` before saving. The bodyless `DELETE` can't carry it, so the editor checks the saved
setting itself before it retries a key removal.

## Storage, keys, backups and upgrades (COD-255)

The vault lives in its own raw SQLite tables next to `app_meta` and `app_diag_events`, made when the agent opens (never
while maintenance runs). They are included in every export as ciphertext. No Pi Durable documents, so no ledger entry.

| Table             | Holds                                                                                                                                                                                                                                 | In exports?        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `app_vault_items` | One row per item: id, tier (`personal`, `bot`, or `provider`), category, name and hint (NULL on personal rows), policy (bot rows; name, hint and policy are nullable from day one), provider, ciphertext, IV, key version, timestamps | Yes, as ciphertext |
| `app_vault_keys`  | The lane data key wrapped by `MIPI_VAULT_KEY`, with the key's fingerprint; the personal vault key wrapped with both the passphrase and recovery key, with PBKDF2-HMAC-SHA-256 parameters stored as JSON                               | Yes, wrapped only  |
| `app_vault_audit` | One row per use or refusal, with the calling conversation. Each row carries the hash of the one before it, so a gap or edit shows (`verifyAudit`). Kept for good                                                                      | Yes                |

**Keys: envelope encryption**

- `MIPI_VAULT_KEY` (32 random bytes, base64) is a secret in each GitHub Environment, `staging` and `production`, never
  the same value in both. `deploy.yml` passes it like the other lane secrets.
- It wraps one random data key per lane, and the data key encrypts the bot and provider rows, so rotating the lane key rewraps one
  row instead of re-encrypting every secret.
- Rotation follows the `_PREVIOUS` pattern: set the new key, put the old one in `MIPI_VAULT_KEY_PREVIOUS` for one
  deploy, and the agent rewraps the data key on open. Then delete the previous one.
- `deploy.yml` always writes both names, an unset one as `off`, as it does for `RELAY_TOKEN_PREVIOUS`:
  `wrangler deploy --secrets-file` only adds. Core accepts only a valid 32-byte base64 key, so `off` is never one.
- `app_vault_keys` stores the key's fingerprint (16 bytes of SHA-256 over a fixed label and the key), so a wrong or
  missing key is caught when the agent opens and before a deploy, not on first use.
- With no bot secrets or provider keys stored, a new key simply replaces the data key: nothing is lost.

**Failing clearly**

- A missing, invalid or wrong key locks the vault alone (`locked: <reason>`), and every secret call refuses with that
  reason. Chat, Telegram and reminders keep working while you fix the key.
- `scripts/deploy.ts vault-check` runs before the backup and `wrangler deploy`. It reads the running agent's admin
  status (`vault`: state, key fingerprint, row counts) and refuses a lane that has bot secrets or provider keys when the deploy's
  `MIPI_VAULT_KEY` is missing, isn't a key, or matches neither the stored fingerprint nor `MIPI_VAULT_KEY_PREVIOUS`.

**Backups and restore**

- The vault is the agent's data, not operational state, so unlike `app_diag_events` it stays in exports. An export
  holds no usable secret without the lane's key.
- The one exception is `app_vault_ephemeral` (MIPI-117): temporary logins from the login card and the card's
  per-task grants. They last one task, at most 20 minutes, so export skips the table like `app_diag_events`, and a
  restore leaves it empty.
- A production backup restored to staging can't open production's bot secrets or provider keys, because the lanes have different keys.
  Existing personal items can still be opened with the old passphrase or recovery key.

**Fixtures (from 0.1.0-beta.1 on)**

- The release that adds the tables runs `pnpm fixture:capture`. `test/fixture-capture.test.ts` seeds a personal row, a
  bot secret and an audit row under the test lane key (`vitest.config.ts`).
- `test/fixtures.test.ts` then checks that a restored fixture unlocks with that key, that its audit chain verifies, and
  that the bot secret's policy still refuses a wrong host. Every fixture, older ones too, must open with the vault open.
- Adding tables is not one-way: an older build ignores them. Removing or reshaping them later would be.

## Optional providers and sandboxes

MiPi's own vault is always there and is the default. Another store, such as Bitwarden, can only hold a bot secret's
value: the policy, approvals and audit stay in MiPi, so removing a provider changes nothing about security.

Every provider is an optional extension and **off** until the owner turns it on in Settings → Vault → Optional sources,
whatever its setup (MIPI-116). A row that names a provider that is off refuses with that reason. Once per lane
(`vault_stores_seeded` in `app_meta`), a provider that already has bot rows and needs no connect step is turned on, so
an upgrade doesn't break secrets that already use it.

**The provider seam** (follows `providers.ts`; `src/agent/vault-connector.ts`)

- Core defines `VaultProviderRegistration` with a canonical ID, a label, optional aliases, and `create(readEnv)`.
  The provider implements single-value resolution, full login resolution, or both. Site logins prefer the full login
  resolver and check the returned sites. Header secrets require the single-value resolver.
- A provider may throw `VaultProviderError` with a reason in its own words, never a token or a value; the refusal and
  the `vault.provider_failed` diagnostic carry it. Any other error is reported without its text.
- Providers register through `vaultProviders` on `MipiExtension`. IDs and aliases must be unique and cannot use `mipi`.
- An external bot row's ciphertext holds its reference. The Vault recognizes stored aliases and decrypts with the
  stored provider ID. It uses the canonical ID for new values and checks for connection credentials under the
  canonical ID before checking aliases.
- A row whose provider isn't installed or fails refuses with that reason (never the provider's error text). Values are
  never stored, only held in memory for one call.

**Bitwarden (MIPI-124, MIPI-125)**

- One optional source connects a dedicated Bitwarden Password Manager account in Settings → Vault. The Vault stores
  the connection credential encrypted and resolves login items, and Secure Notes as
  single-line header secrets, through Bitwarden's HTTP API and Web Crypto. `setup.choices` takes the kind to list.
- Optional `BITWARDEN_IDENTITY_URL` and `BITWARDEN_API_URL` cover the EU cloud and self-hosted servers.
- The one-time enabled-source migration carries forward the previous login source and clears an obsolete automatic
  enable when there is no connection. Existing encrypted references and credentials keep their original AAD.

**Sandboxes (COD-191 / COD-261), once MiPi moves to Workers Paid**

- Cloudflare's Sandbox SDK and Containers support outbound Workers: per-host handlers outside the sandbox that add
  credentials to its HTTPS requests. The sandbox gets a placeholder; the handler runs the same policy as
  `fetchWithSecret`, then injects the value.
- A handler runs while the container's request is in flight, so it can't park for an approval. It allows only grants
  approved before the sandbox runs, or `auto` reads in a clean owner run, and answers 403 to anything else.

## Phases and issues

Seven issues, one branch and PR each, under COD-254. 1 to 3 make bot secrets usable, 4 adds personal items, and 5 to 7
build on them. Each PR carries a changeset and its docs, and updates this file.

| #            | Issue                               | Scope                                                                                                                                                                                                                                          | Needs         | Status  |
| ------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------- |
| 1 · COD-255  | Vault core                          | Tables, envelope keys and AAD, `MIPI_VAULT_KEY` and `_PREVIOUS` in `deploy.yml`, the deploy's vault check, vault status in admin status. `fetchWithSecret` with bot scoping, URL, header and redirect rules, the ask decision, scrubber, audit | —             | Done    |
| 2 · COD-256  | Vault routes and space              | `/api/vault/*` behind the owner check, same-origin checks on changes, JSON only on POST, PUT and PATCH, `no-store`. The Vault space: bot secrets and their policy, the bots checklist, the audit view, **Make a lane key**                     | 1             | Done    |
| 3 · COD-257  | Vault extension                     | `vault_list`, `secret_get`, `secret_request`, approval cards that name the secret, offered in `main` and `default`                                                                                                                             | 1             | Done    |
| 4 · COD-258  | Personal items                      | `src/lib/vault-crypto.ts`, encrypted names and hints, unlock, recovery key, idle lock, CSP on `index.html`                                                                                                                                     | 2             | Done    |
| 5 · COD-259  | Assistant asks for a missing secret | A masked input card with the policy pre-filled: Save & continue, Save locked, Deny                                                                                                                                                             | 2, 3          | Done    |
| 6 · COD-260  | Bitwarden spike, then extension     | HTTP API with Web Crypto; `optional/bitwarden/`                                                                                                                                                                                                | 1             | Done    |
| 7 · COD-261  | Sandbox egress (COD-191)            | Outbound Worker handler using the same policy; only pre-approved grants or clean `auto` reads pass                                                                                                                                             | 1, containers | Planned |
| 8 · MIPI-106 | Site logins                         | A generic form login: MiPi signs in with a username and password, keeps the session in memory, signs in again when signed out                                                                                                                  | 1, 2, 3       | Done    |
| 9 · MIPI-116 | Logins and Secrets                  | Settings → Vault with two lists, write-only values, no kind switching, `first-use` default with `approvedHosts`, hostless secrets, optional sources off by default                                                                             | 1, 2, 8       | Done    |

**Owner setup:** in Settings → Vault, choose **Make a lane key** and copy a different key for each lane,
then GitHub → the MiPi repo → **Settings** → **Environments** → **staging** → **Add environment secret**, name
`MIPI_VAULT_KEY`; the same in **production** with a **different** key. See [Deployment](deployment.md#the-vault-key).

## Decisions

Resolved on 28 Nov 2026 and recorded on COD-254.

- **Missing or wrong key:** the vault alone refuses (`locked: <reason>`). Chat, Telegram and reminders keep working.
- **Vault UI hosting:** no separate static deploy for now.
- **Who can use secrets:** the tools are offered in `main`, and in `default` only to a conversation that acts for a
  bot (MiPi, a purpose bot, a cobot: `botScopedTools`, MIPI-136). Each secret names its bots. Cobots inherit their bot's
  grants; side chats, plain chats from before bots and forks have none, and aren't offered the tools.
- **Reads without approval:** only `auto` secrets through `secret_get`, on listed hosts, in owner runs that touched no
  untrusted content. Every write and every bot hop asks.
- **Egress lock (MIPI-119, Dec 2026):** a conversation that read a secret's response records the destination hosts
  (`app.private-origins`, `src/agent/egress-lock.ts`) until a plain reset. While it holds any, `web_fetch` and
  `browser_open` open only an address the chat has seen (MIPI-202, `src/agent/seen-addresses.ts`; before that they
  asked), a secret read on another host asks whatever its `botAccess`,
  and the untrusted-turn gate asks on owner turns and refuses relay and bot turns. The set travels with `message_bot`,
  bot replies (with the replier's untrusted mark), `search_history` and forks. Plain core functions, not a connector:
  nothing registers into it.
- **Login read paths (MIPI-119, Dec 2026):** `vault_request_login` may declare up to 8 read paths (exact, or `/prefix/*`
  on whole segments; no query, fragment, wildcard elsewhere or whole site). An unwarned card's grant then covers
  `GET`/`HEAD` on those paths for the task, and those reads don't count as untrusted for the card's run check; any other
  read ends the cover. Redirects are checked per hop. The paths live in `app_vault_ephemeral.read_paths` (an additive
  column on a table that is never exported) and never in a saved `SecretPolicy.paths`.
- **Missing-secret card:** policy is set on the card itself, with Save & continue or Save locked.
- **Bitwarden:** HTTP API with Web Crypto first.
- **Audit log:** kept for good, with no trimming. A later cap must store a pruning anchor (the last pruned id and its
  hash), or the chain stops verifying.

Made while building COD-255:

- A policy names one port at most; 443 is the default and isn't stored.
- A change (`secret_request`) gets a redirect back unfollowed; only reads follow.
- `Set-Cookie` is dropped from what the model sees: a session cookie is a credential of its own.
- A provider's error text never reaches a refusal: it could hold what the provider resolved.
- The deploy compares the key's fingerprint, not only its presence, so a wrong key is refused before it ships. A new
  lane (no agent yet) still has its key's format checked.

From the review of PR #63:

- Addresses and redirect locations with control characters or spaces are refused before parsing.
- The header template is filled with a replacement function, so a value with `$` patterns is sent exactly as saved.
- A provider's `resolve` runs within the request deadline.
