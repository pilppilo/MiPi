---
"mipi": minor
---

MIPI-140: extensions can mount their own `/api/*` routes, through one core connector, without core or the Worker naming them.

**Added**

- An extension can declare `routes`: a lowercase prefix under `/api/` (such as `/api/plugs`), with an optional OAuth-style `callbackPath` and request body limit (32 KiB by default, at most 256 KiB). The Worker forwards an owner's `/api/*` request that no core route takes to the agent's one generic RPC, `handleExtensionRoute`, which hands it to the active extension whose prefix it is under.
- Core keeps every rule: the owner's sign-in, the same-origin rule for mutations (`403`) and for reads (a cross-site `Sec-Fetch-Site` is refused), the body limit (`413`), and a 1 MiB cap on replies (`502`). Only a declared `callbackPath` may be reached cross-site, by `GET`, still behind the sign-in. A handler that throws gives a safe `503`, and its error goes to the diagnostic log under `ext:<name>`. Refusals in the agent are logged there too (`route.csrf`, `route.too_large`), with the path and never the query.
- Every extension route reply, errors included, carries `Cache-Control: no-store` and `Vary: Origin, Sec-Fetch-Site`. An extension can't set cookies on the site (`Set-Cookie` is dropped), and never sees the owner's credentials (the cookie, the Access JWT, `Authorization`).
- Core's own subtrees are reserved whole (`/api/admin`, `/api/health`, `/api/push`, `/api/relay`, `/api/sessions`, `/api/spike`, `/api/telegram`, `/api/unlock`, `/api/vault`): an unknown path under one stays core's `404` and never reaches an extension.
- No extension uses it yet; Plugs (MIPI-139) will be the first.

**Changed**

- The agent refuses to open if an installed extension's route prefix is malformed, overlaps core's or another extension's, or declares a callback path outside its prefix. A replaced extension's routes are checked too, but not mounted: its paths are not found. An extension may keep the prefix of the one it replaced.
- Lint: code in `src/worker/` may not import `src/extensions/`.

**Pi Durable**

- No version change. No ledger change.

**Migration**

- Nothing is stored differently. Not one-way.
