---
"mipi": minor
---

MIPI-139 (slice 2): Plugs sign in with OAuth 2.1, and the tokens live in the one Vault.

**Added**

- Settings → Plugs: **OAuth 2.1** as a way to sign in. **Connect** sends the owner's own browser to the service's sign-in page, and the service sends it back to Settings → Plugs on that plug, with a notice in MiPi's own words. A saved OAuth plug shows **Connected**, **Not signed in** or **Needs reconnect**, with **Connect**, **Reconnect** and **Disconnect**; the plug list says **Sign in** or **Reconnect** on its row. **Advanced** takes a client ID the owner registered by hand; its client secret is typed next to Connect, goes straight to the Vault, and is never saved with the plug or shown again.
- The sign-in follows MCP's authorization spec: RFC 9728 protected resource metadata (from the plug's `WWW-Authenticate` challenge, then its well-known address), checked to be for this plug; RFC 8414 metadata with an OpenID fallback; RFC 7591 dynamic registration; PKCE with S256 (a server without it is refused); and `resource` (RFC 8707) on the authorization and token requests. Every address a server names must be https, a public host, never MiPi's own, and is never reached through a redirect.
- `/api/plugs/:id/oauth/start`, `/api/plugs/oauth/callback` (the one cross-site path) and `/api/plugs/:id/oauth/disconnect`. The return is refused cleanly for a missing, expired, replayed or forged `state`, for a plug that moved or stopped using OAuth while the owner signed in, and when the service says no. It lists the plug's tools straight away when it can.
- Vault OAuth sign-ins (`category: "oauth"`, `policy.oauth`): one host, `botAccess: "auto"`, `POST`, and `OAUTH_INJECT` (no `{}`, so an older build refuses the row). The access token goes as `Authorization: Bearer`; one due within a minute is renewed first, and a `401` renews once and sends again. Renewals run one at a time per sign-in, so calls that start together never race a rotating refresh token. Every token the call saw, old and new, and the client secret, are scrubbed from answers and errors. A refusal the server gives for good (`invalid_grant`, `invalid_client`, `unauthorized_client`) marks the sign-in **Needs reconnect**, and every call refuses until the owner reconnects.
- An in-flight sign-in (its PKCE verifier and client details) is kept for ten minutes in `app_vault_ephemeral`, encrypted under the data key and bound to its `state`; the row is named by a hash of the state, used once, never exported, and wakes the alarm for its expiry.
- Settings → Vault lists OAuth sign-ins under **Connected sign-ins**, read-only.
- `docs/plugs.md` (signing in, renewing, your own client, which lanes can sign in, Cloudflare, Plane) and `docs/vault.md` (connected sign-ins).

**Changed**

- An OAuth sign-in is only for the plug that connected it: `vault_list` leaves it out, `secret_get` and `secret_request` refuse it (`SecretCall.oauth`), it isn't a header secret in any picker, and `/api/vault/items` won't create, edit, convert or delete one. Its bots follow the plug's; changing the plug's address, switching it away from OAuth, removing it or disconnecting it removes the sign-in from the Vault. A client can never name a plug's Vault sign-in: only the return sets it.
- The temporary-login sweeper only ends rows that belong to a run (temporary logins, card grants): chats and reminders running while the owner signs in leave an in-flight sign-in alone, and its own time ends it.
- The spike-token cookie is `SameSite=Lax` instead of `Strict`, so an OAuth sign-in's return arrives signed in on spike-token lanes too. Lax still withholds it from every cross-site POST, PUT, PATCH, DELETE, fetch and frame, and mutations still check `Origin` and `Sec-Fetch-Site`.
- Dynamic registration asks to be a public client when the server allows it (or doesn't say), and otherwise as the server prefers, instead of always asking for `none`.
- Renaming an OAuth plug renames its sign-in in the Vault.
- Plug tools that start together share one MCP handshake instead of racing two; one another call opened is shared only when it worked.
- A refresh whose plug was signed in again or out while the server answered keeps nothing (409), as for a moved plug.
- The landing page keeps its query when it opens the session, so the sign-in's return reaches Settings.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- No schema change. OAuth sign-ins are rows in `app_vault_items` (in exports and backups, so a restore keeps them signed in); in-flight sign-ins are rows in `app_vault_ephemeral` (never exported). Rolling back works: an older build reads an OAuth sign-in's policy as invalid and refuses it, and its plugs show no sign-in. Not one-way.
- A spike-token cookie set before this release is still `Strict` until the owner unlocks again; unlock once (or wait for it to expire) before connecting an OAuth plug on a spike-token lane.
