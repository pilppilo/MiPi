---
"mipi": patch
---

MIPI-112: a site login can take its username and password from a Bitwarden Password Manager login item.

**Added**

- **Bitwarden logins provider** (`bitwarden-login`, a second registration in `src/extensions/optional/bitwarden/`). A site login can name provider **Bitwarden logins** and store only a login item's UUID. Each sign-in reads the item's username and password fresh, after the policy and any approval; neither is stored or cached. Plain HTTP and Web Crypto: a personal API key login (`client_credentials`, scope `api`, a stable device id derived from the client id), the account's private key under the user key, organization keys by RSA-OAEP-SHA-1 from `/accounts/profile` (read once per login when an item needs one, and only that item's organization unwrapped), a 401 on the item or the profile logging in once more, an item's own key when it has one, then the fields (EncString type 2, MAC checked first). One item per read (`/ciphers/<uuid>`), never `/sync`. Same hardening as the Secrets Manager provider: no redirects, 256 KiB cap, UUID checked before the path, safe reasons only, raw key bytes zeroed after import, and the shared EU or self-hosted URL variables.
- **Connect it in the Vault.** The web Vault has a card per provider that needs connecting, with **Connect**, **Reconnect** and **Disconnect**. For Bitwarden logins it asks for the dedicated MiPi account's email, master password and API key. The browser derives the master key itself (PBKDF2-SHA-256 with Web Crypto, or Argon2id with `@noble/hashes`, pure JS, so the CSP is unchanged), so the master password never leaves the tab. MiPi stretches the key, logs in, opens the user key and the private key as proof, and keeps the credential encrypted in a provider-tier vault row (`store:bitwarden-login`). A wrong password or API key is refused and nothing is stored. No GitHub secret, no script, no redeploy. Setup for a dedicated MiPi Bitwarden account that sees one shared collection only is in `docs/deployment.md`.
- A generic provider setup seam: a vault provider can declare `setup` (form fields, one of them `local`, plus `begin`, which answers how to derive a key, and `finish`, which turns the fields and the derived key into the credential). Owner routes `POST /api/vault/stores/<id>/setup` (`step` `begin` or `finish`, the derived key as base64 32 bytes) and `DELETE` to disconnect. Only a provider's own `VaultProviderError` reason reaches the owner. The provider list carries `setup.fields` and `setup.connected`. The vault logs `vault.provider_connected`.

**Changed**

- The vault provider seam: a `VaultProvider` is now tagged by `kind`, and a resolve gets the provider's stored credential when it has a setup. A `secret` provider resolves one string as before; a `login` provider resolves `{ username, password }` and backs site logins only. The admin and web provider list carries each provider's kind.
- A site login's stored username is optional when a login provider backs it: then it is only a display label for `vault_list` and approval cards (no live lookup there), and the provider's username signs in. Site logins with MiPi's own password or a secret provider's still need one; a login provider can't back a header secret. Both are refused on save, edit and use. While a provider is turned off, its rows' metadata and policy edits (such as revoking a bot) still save, and a new value under it is refused as "isn't installed".
- The in-memory session's fingerprint includes the username as resolved, so a username or password changed in Bitwarden signs in again on the next use.
- A username a provider resolves is checked (1–256 characters, no control characters) before it goes into a form.
- A login provider also resolves the websites its item is for, and MiPi signs in only when the site login's host is one of them (or under a parent that counts subdomains). A wrong item reference refuses and names the address to add, instead of sending one site's password to another. For Bitwarden: the item's **Website** entries, decrypted like its other fields; default and base-domain matches count subdomains, host, exact and starts-with count that host alone, and regular-expression, never and app URIs don't count. An item with **Master password re-prompt** on refuses.
- Connecting a provider makes its HTTP calls outside the Durable Object's exclusive section; only storing the credential takes it, so a slow Bitwarden never stalls chat, doors or alarms.
- **Disconnect** asks for confirmation, drops the provider's login and keys from memory (also whenever a resolve finds no stored credential), and logs `vault.provider_disconnected`. The docs say that it doesn't revoke the credential at Bitwarden or in earlier backups, and how to rotate it.
- The web form: with a login provider, **Username** becomes an optional **Account label** and the value field reads **Login item reference**; header secrets aren't offered a login provider.

**Pi Durable**

- None.

**Migration**

- None for existing rows. A site login saved with no username (only possible with the new provider) reads as invalid on an older build and refuses there; it works again after rolling forward. Not one-way.
