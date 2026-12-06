---
"mipi": minor
---

MIPI-116: Vault rebuild 1. Settings → Vault is now two plain lists, Logins and Secrets, with safer defaults, and Bitwarden is an optional source that stays off until you turn it on.

> [!WARNING]
> **One-way:** items can now use "Ask on first use" (`first-use`), store `approvedHosts`, and a secret can list no hosts. An older build refuses those rows (they fail closed), and it treats every optional source as on whenever it has its setup. Rolling back past this release leaves new items unusable until you upgrade again.

**Added**

- **Logins and Secrets lists in Settings → Vault.** A login is a site, username, password and an optional name (it defaults to the site). A secret is a name, a description and a value, sent as `Authorization: Bearer {}` unless you change the header. Form-login settings, header, hosts, methods, paths, port, expiry, bots and "Ask every time" sit under **Advanced**.
- **Ask on first use** (`first-use`), the default for new items, which are also MiPi only by default. MiPi asks the first time it uses an item on a site. Approving a read you started, on a turn that read nothing untrusted, remembers the site under **Approved sites** once the value resolves, any sign-in works and the site answers below 400, and later clean `GET`/`HEAD` reads there go ahead. The approval card says so. The card names the header a secret is sent in. For a secret that lists no sites, the card opens with "New site for <name>: <host>" when you haven't approved that host for it, so a look-alike address stands out. Writes, and untrusted, non-owner or automated turns, always ask. An edit can only remove approved sites, never add them, and leaving "Ask on first use" forgets them.
- **Secrets with no hosts.** A secret may list no sites. It then asks on first use for each site (it can't be set to "Allow reads") and is bound to that call's site, so a redirect elsewhere drops it.
- **Optional sources** switches in Settings → Vault for Bitwarden Secrets Manager and Bitwarden logins, independent of their setup. An item from a source that is off refuses before anything is asked or approved. It stays editable, can't take a new value from that source, and **Replace** moves it to a typed value.

**Changed**

- Values are write-only: you change one with **Replace**, never see it.
- Bots no longer see a login's username (often an email address) in `vault_list`: a login's name tells accounts on one site apart, and two logins for one site must have different names. The approval card, which only you see, still shows the username.
- Disconnecting a Bitwarden source says that backups still hold the connection and that rotating the API key revokes it.
- A login can't become a secret and a secret can't become a login, in the UI or in core. Add a new item instead.
- Every optional vault source is off by default. A lane whose secrets already use Bitwarden Secrets Manager turns it on once by itself (`vault_stores_seeded`), so they keep working.
- The Vault space keeps only Personal items; logins and secrets moved to Settings → Vault.
- A missing-secret save now uses "Ask on first use", and Save & continue approves the site it was asked for. The card warns when the turn read outside content (a page can try to trick a bot into asking for a key) or didn't start with a message from you. A warned card's Save & continue only saves the secret: it doesn't add the site to Approved sites, and the bot's next call with it asks again.
- The lane key help mentions `.dev.vars` for local runs.

**Fixed**

- A lane whose secrets use Bitwarden Secrets Manager no longer misses its one-time turn-on when its token is unset for one start: the provider waits in `vault_stores_seeded` and is turned on at the next start where it is installed.
- A login named like its site in different case ("Reddit.com") no longer repeats the site under its name.
- Settings no longer overflows sideways on a phone (from #104).
- The short-value hint now says to add a password as a Login.
- Two logins for one site can no longer share a name through a site variant (`reddit.com` and `www.reddit.com`, or `old.reddit.com`). A pair saved before this release that still shares one is marked in `vault_list` and always asks, so the card names the account.
- Picking a Bitwarden login fills its name from the item's name only, never with its username, which bots would see.
- Changing a login's site or port moves a login page and form address still at the old site's default to the new site, and a refused login address opens **Advanced**.
- A secret with no listed sites set to "Ask every time" no longer calls every host "new" on its card. It says to check the address instead.
- A web tab on this build no longer disconnects from an agent built before it while a secret card is pending: a request without the turn's warnings reads as warned.
- A login that shares its name with another for its site no longer promises later reads on its card, nor remembers the site: it asks every time until renamed, and the card says so.

**Pi Durable**

- None. No ledger changes.

**Migration**

- None needed: the new policy fields are optional, and old rows read as before. Existing "Ask every time" items stay as they are.
