---
"mipi": patch
---

MIPI-114: Bitwarden logins is optional, you pick a login by name, and editing a secret's type is findable.

**Added**

- **Settings → Vault**: turn on the vault providers you connect in the Vault. Each is off until turned on. Off, the Vault shows no Connect card for it, it isn't offered for new secrets, Connect refuses, and secrets that use it refuse with "it's turned off". Turning it off keeps the stored connection, so turning it back on needs no new Connect, and drops the login held in memory. Kept in `app_meta` (`vault_stores_enabled`), so an export carries it.
- **Pick a login by name.** With a connected provider that lists its entries, the Add secret form shows a **Login** list ("Reddit · alice") instead of an item reference. Picking one fills in the name and the site when they are empty. Bitwarden reads the list with one `GET /ciphers` and decrypts names, usernames and websites only, never passwords. An item it can't open is left out. Generic seam: `VaultProviderSetup.choices`, owner route `GET /api/vault/stores/<id>/choices`, at most 500 entries.
- The Connect card shows the provider's own steps (`VaultProviderSetup.help`). For Bitwarden: use a separate account, where the API key is, and that the master password stays in the browser.
- Owner route `PUT /api/vault/stores/<id>/enabled` (`{ enabled }`). The provider list carries `setup.enabled`, `setup.choices` and `setup.help`.

**Fixed**

- Editing a saved secret: **Type** now lists every type while the vault is open. Picking the other kind (header secret ↔ site login) ticks **Replace value** for you. Before, Site login only appeared after ticking a checkbox placed below it.
- The edit form scrolls into view when opened, since it opens above the list.
- Review of main (`f230fc8`):
  - **Bot access across a kind change.** Changing a secret between a header secret and a site login turns a carried-over "Allow eligible reads" (`auto`) into "Ask for approval", in the form (with a note) and in `updateBotSecret`. A header token's reads aren't a form sign-in, and the reverse. "None" stays "None". The owner can allow it again in a later edit, and choosing `auto` from a saved `approve` in the same edit still counts.
  - **Bitwarden forgets its key.** Disconnecting, turning it off, or replacing the connection now zeroes the client's raw user key and drops its keys (`BitwardenLoginClient.dispose`), rather than only dropping the reference.
  - **Sibling subdomains stay strict, now documented.** An item saved with only `old.reddit.com` isn't for `www.reddit.com`. Bitwarden's base-domain match uses the Public Suffix List, which MiPi doesn't carry, and guessing without it could reach `co.uk`. The refusal names the address to add. The reasoning is in `loginSiteMatches` and `docs/vault.md`.

**Pi Durable**

- None.

**Migration**

- None. Bitwarden logins starts off on every lane. An older build ignores `vault_stores_enabled` and treats the provider as on.
