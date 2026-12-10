---
"mipi": minor
---

MIPI-144: Plugs directory, sign-in auto-detection, and fixing plugs from chat. "Connect GitHub" no longer stalls on an address and a sign-in method, and a service without one-click OAuth leaves no broken plug behind.

**Added**

- A built-in Plugs directory (`src/extensions/optional/plugs/directory.ts`): Cloudflare, Cloudflare Docs, GitHub, Plane, Linear, Notion, Exa, Context7, DeepWiki, Sentry, Stripe, Supabase and Atlassian (MCP v2, `/v2/mcp`), each with its official Streamable HTTP address and the sign-in that works from chat (GitHub and Plane with a Vault token). Settings gets it with `GET /api/plugs` (`directory`), so it lives only in the optional extension.
- `plug_directory`: a bot looks a service up by name, alias or what it does. Reads only the static list: `replay: "safe"`, no card, and it doesn't taint the turn.
- `plug_add` with `auth: "auto"`, now the default when no secret or client ID is given: after the owner approves, one unsigned MCP `initialize` finds out whether the service is public (added, tools listed), signs in with OAuth (MiPi registers, adds the plug and starts the sign-in in that one approval), or takes a key (nothing added; the bot gets the names of the Vault secrets it could use, or is told to ask with `vault_request_secret`). The older HTTP+SSE transport, redirects and errors add nothing. Nothing reaches the service before the approval.
- `plug_add`'s `name` is optional: the directory's name, or the service's own from its address (`mcp.linear.app` → Linear).
- `plug_update` (rename, or change how a plug signs in) and `plug_remove`, both approval-gated like `plug_add`, reading the owner's answer first. A purpose bot changes or removes only plugs that are its own alone; MiPi any plug.
- Settings → Plugs: **Quick add** on the Add plug form fills in a directory entry's name, address, sign-in and required headers, and says what's left to do (the Vault token, the header to fill, the docs).
- Profiles: `plug_directory`, `plug_update` and `plug_remove` join `plug_add` and `plug_connect` on `main` and on `default` for purpose bots; never cobots, side chats, `empty` or `pidu`.

**Changed**

- The plugs prompt section (still static, so the prefix stays cached): look a named service up first, name plugs after the service, use `auth: "auto"` when unsure, don't retry `plug_connect` after a service refuses one-click sign-in, and fix plugs with `plug_update` or `plug_remove` instead of adding duplicates.
- Plugs: signing in is two steps in `ops.ts`, `prepareSignIn` (discovery and registration, keeping nothing) and `beginSignIn`. Removing and changing a plug are shared ops (`removePlugIn`/`afterRemove`, `updatePlugIn`/`afterUpdate`) for the routes and the chat tools.
- A service with no one-click OAuth sign-in is now described in plain words naming its host, in chat and in Settings, with the two ways that work: a Vault token, or a client registered by hand under Advanced.
- `docs/plugs.md`: the directory, `auth: "auto"`, and fixing plugs from chat.

**Fixed**

- `plug_add` with OAuth (asked for, or found by `auto`) no longer saves a broken plug when the service won't register MiPi: registration runs before the plug is kept, and a sign-in that still can't start takes the plug back.
- `plug_connect` after such a refusal tells the bot not to retry, and to switch the plug to a Vault token with `plug_update`.
- A registration that fails on the way (no answer, a redirect, a 5xx, a 429 rate limit or a 408 timeout) is reported as "failed for now, try again later", never as "no one-click sign-in": only a service that answers no, or with nothing usable, gets the switch-to-a-token advice.
- When MiPi adds a plug for other bots, the Vault secrets it names are only those MiPi itself can pass back to `plug_add` (granted to MiPi and to every bot the plug is for).
- Settings → Plugs refuses a header line with no value (a quick-add header left unfilled) instead of saving it empty, but only while a Vault secret is chosen: switching to OAuth or Nothing no longer blocks Save over the hidden headers.

**Pi Durable**

- No version change. No ledger change.

**Migration**

- Nothing stored changes. `GET /api/plugs` gains `directory`. Not one-way.
