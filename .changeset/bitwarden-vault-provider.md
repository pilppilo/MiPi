---
"mipi": patch
---

MIPI-77: Bitwarden Secrets Manager as an optional vault provider.

**Added**

- **Bitwarden provider** (`src/extensions/optional/bitwarden/`). With `BITWARDEN_ACCESS_TOKEN` set (a machine account's access token), a bot secret can name provider **Bitwarden** and store only the secret's UUID. Its value is read from Bitwarden for each request, after the policy and any approval, and never stored or cached. Plain HTTP and Web Crypto: one HKDF-SHA-256 for the access token's key, AES-256-CBC with HMAC-SHA-256 (EncString type 2, MAC checked first) for the login payload and each value. Only a 64-byte organization key is accepted; a newer COSE key refuses with a clear reason. Requests never follow a redirect and read at most 256 KiB; the reference must be a UUID before it goes in the path.
- The login (bearer token and organization key) is kept in memory until a minute before it expires, shared by concurrent calls, and renewed once on a 401.
- Optional `BITWARDEN_IDENTITY_URL` and `BITWARDEN_API_URL` for the EU cloud or a self-hosted server: https only, no IP, local host, query or credentials.
- Unset, blank or `off`, the provider is off and rows that name it refuse. A malformed token or URL never stops the agent composing: Bitwarden secrets refuse with that reason.
- `vault.provider_failed` in Diagnostics (warn) when a provider can't resolve a secret, with the provider and secret id only.
- The deploy writes `BITWARDEN_ACCESS_TOKEN` (an unset one as `off`), and passes the URL variables only when set.
- `pnpm check` refuses core code (outside the model seam, comments aside) that names an optional extension, so a provider's URLs and settings stay in its folder.

**Changed**

- The vault provider seam: `VaultProviderRegistration` is now `{ provider, label, create(readEnv) }`, returning the running `VaultProvider` or `undefined` when unconfigured; ids are still checked at compose time. A provider can throw `VaultProviderError` with a safe reason, which the refusal now carries; any other error text is still dropped.

**Pi Durable**

- None.

**Migration**

- None. Existing rows are unchanged; nothing is one-way.
