---
"mipi": minor
---

MIPI-148: Plugs sign in with MiPi's OAuth client metadata document where a service takes one, and check the issuer on the way back.

**Added**

- **Client metadata document (CIMD).** MiPi publishes its OAuth client metadata at `/api/plugs/oauth-client.json` (no secret in it, https only, `Cache-Control: public, max-age=3600`). When an authorization server says it takes such documents (`client_id_metadata_document_supported`), MiPi signs in with the document's address as its client ID, with no registration round trip. The order follows MCP's authorization spec: your own client first, then the document, then dynamic registration (RFC 7591), then the no-one-click guidance as before. The same order applies in Settings → Plugs and in chat (`plug_add` with `auth: "auto"` or `"oauth"`, and `plug_connect`). Renewing a token reuses the document's client ID. In local development over http, MiPi registers as before.
- **Issuer check (RFC 9207).** When an authorization server says it sends `iss` on its return, a return without it, or one naming another server, is refused before the code is used. A return naming another server is refused even where the server didn't say it sends `iss`. Settings shows "The sign-in came back from a different server than the one it started at.", and a chat that started the sign-in hears the same in MiPi's words.
- **Public extension paths.** An extension route may declare `publicPaths`: exact paths anyone may `GET` or `HEAD` without the owner's sign-in, with their own `Cache-Control` on a `200`. The Worker sends only those reads to the agent before any sign-in, never names the extension, and the agent serves them only while that extension is active. Every other method and path still needs the owner. A public read doesn't count as a visit that names MiPi's own address.

**Changed**

- With Cloudflare Access, `/api/plugs/oauth-client.json` needs its own Bypass policy (see `docs/cloudflare-access.md`), because a server fetching the document must not be redirected to Access's sign-in.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. A sign-in already under way when the update lands finishes without the issuer check; no stored data changes shape (a sign-in made with the document keeps the document's address as its client ID).
