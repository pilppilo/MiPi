# Plugs

Plugs connect MiPi's bots to any remote service that speaks MCP (the Model Context Protocol). You add a service's address once, in **Settings → Plugs** or by asking MiPi in chat, choose which bots may use it, and those bots can list its tools and call them.

> Plugs is new in alpha.

## Add a plug

1. In **Settings → Plugs**, choose **Add plug**. Under **Quick add**, pick a well-known service from MiPi's built-in directory to fill in its name, address and sign-in (see [The directory](#the-directory)), or leave it on **Other**.
2. Give it a name and the service's MCP address, starting with `https://`. MiPi uses MCP's Streamable HTTP transport, up to MCP 2026-07-28. A service that only offers the older HTTP+SSE transport is refused, with a message saying so.
3. Choose how MiPi signs in:
   - **Nothing**, for a public service.
   - **A Vault secret**, for a service that takes an API key in a header. Add the key in **Settings → Vault** first, as a secret sent the way the service expects (most take `Authorization: Bearer <key>`). The secret must allow `POST` to the plug's address, and its bots must include the bots that will use the plug. Headers that aren't secret, such as a workspace slug, go in **Other headers**; the header the secret itself goes in can't be one of them.
   - **OAuth 2.1**, for a service you sign in to. See [Sign in with OAuth](#sign-in-with-oauth).
4. Tick the bots that may use it. MiPi is ticked by default. A cobot uses its bot's plugs; a side chat uses none.
5. Save, then open the plug and choose **Get tools**. MiPi asks the service which tools it offers and keeps that list. Choose **Refresh tools** when the service changes: see [Review changed tools](#review-changed-tools). MiPi reads up to 10 pages of a service's tool list and says so when it had more. It also asks anew which version of MCP the service speaks. Until the next refresh, a service that spoke an older version isn't asked for the newest one on every connection, only if it turns the older one away. A new address clears the plug's tools and starts every tool on the default again.

## Add a plug from chat

Ask MiPi, or a purpose bot, in its own chat: "connect GitHub", or "connect the MCP server at https://…". For a service you name without an address, the bot looks it up in the built-in directory first (`plug_directory`), then on the web if it can search, before asking you. It uses `plug_add`, and you approve on a card first. The card names the plug, its full address, the bots it's for and how it signs in. Nothing is added, and the service isn't even contacted, until you approve.

The bot names the plug after the service (GitHub, Cloudflare), never a nickname; left out, MiPi takes the directory's name or the service's own from its address.

When the bot isn't sure how a service signs in, it asks for `auth: "auto"` (the default). After you approve, MiPi sends the service one unsigned MCP request and goes by its answer:

- **It answers as an MCP server:** it's public. It's added and its tools listed.
- **It asks for a sign-in and publishes OAuth metadata:** MiPi registers itself with the service, adds the plug and starts its sign-in, all in that one approval, and the bot sends you the link.
- **It asks for a sign-in but has no OAuth MiPi can use:** it takes an API key. Nothing is added. The bot names the Vault secrets it could use (never their values), or asks you for one with a Vault request, then adds it again with that secret.
- **Anything else** (the older HTTP+SSE transport, a redirect, an error): nothing is added, and the bot says why.

A service that signs in with OAuth but doesn't let MiPi register itself (GitHub, for example) leaves nothing behind either: no half-made plug. The bot tells you, naming the service's host, that it has no one-click sign-in, and offers the two ways that work: an API key or personal access token in the Vault (fastest), or an OAuth app you register with the service yourself and add under **Settings → Plugs → Advanced**. It won't keep retrying the sign-in.

- **A public service** is added and its tools are listed straight away.
- **A service that takes an API key** signs in with a Vault secret the bot can already use: the bot names it (from `vault_list`), never the key itself. If there's none, the bot asks you for one with a Vault request first. Other headers that aren't secret, such as a workspace slug, go with it.
- **A service that signs in with OAuth** (Cloudflare, for example) is added and its sign-in starts in the same approval. The bot sends you a link in the chat you asked from, web or Telegram. Open it in a browser where you're signed in to MiPi, within ten minutes, and sign in. When you come back, the chat hears how it went and the bot tells you which tools it found. If the sign-in fails or you cancel, the bot says so in MiPi's own words.
- **Signing in again later**: ask the bot to reconnect the plug. It uses `plug_connect`, which also asks first. A reconnect keeps the tools the plug had; refresh it in Settings to review any change.
- **Fixing a plug**: the bot renames a plug or changes how it signs in with `plug_update`, and removes one with `plug_remove`, instead of adding a duplicate. Both ask first. A changed sign-in on a plug that never listed its tools lists them; one that has tools keeps them until you choose **Refresh tools**. Switching away from OAuth, or removing the plug, removes its sign-in; a Vault secret it used stays.

What stays in Settings:

- Every new tool starts on **Ask first** for what it changes. Allowing or blocking tools is yours, in **Settings → Plugs**.
- A purpose bot adds plugs for itself only, and changes or removes only plugs that are its own alone. MiPi adds them for itself, or for the live bots you name, and may change or remove any plug. Cobots and side chats can't add, change or remove plugs.
- A service whose OAuth client needs a client secret is connected in **Settings → Plugs → Advanced**: a secret never goes through chat.
- Signing in from chat needs MiPi to know its own web address, which it learns the first time you open it in a browser. Until then the bot says so, and you can connect in Settings.

## The directory

MiPi ships a short list of well-known MCP services, each with its official Streamable HTTP address and the sign-in that works from chat. Settings' **Quick add** and the bots' `plug_directory` read the same list; it has no network access of its own.

| Service                                                         | Signs in with                                                                                                                           |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare, Linear, Notion, Sentry, Stripe, Supabase, Atlassian | OAuth                                                                                                                                   |
| Exa                                                             | OAuth, at `https://mcp.exa.ai/mcp?login`. Keyless Exa refuses (403) requests from networks it can't verify, such as Cloudflare Workers. |
| Cloudflare Docs, Context7, DeepWiki                             | Nothing (public)                                                                                                                        |
| GitHub                                                          | A Vault secret: `Authorization: Bearer <personal access token>`. GitHub's MCP server doesn't let MiPi register itself for OAuth.        |
| Plane                                                           | A Vault secret: `Authorization: Bearer <API token>`, plus the `X-Workspace-slug` header                                                 |

A service that isn't listed still works: give its HTTPS address.

## Sign in with OAuth

1. Add the plug with **Sign in: OAuth 2.1** and save it.
2. Open the plug and choose **Connect**. Your browser goes to the service's own sign-in page. Sign in there and allow MiPi.
3. The service sends you back to **Settings → Plugs**, on the plug, with **Connected** under **Connection**. MiPi lists the plug's tools straight away when the service lets it.

Behind the scenes, signing in is MiPi's own code and follows MCP's authorization spec; the official MCP client (MIPI-261) speaks only the protocol, and never gets a token, a client secret or a registration. MiPi finds the service's authorization server from the plug's address (RFC 9728, then RFC 8414 or OpenID metadata), picks the client it signs in as, and signs you in with PKCE (S256). Every address a service names must be `https`, a public host, and never MiPi's own, and MiPi never follows a redirect to reach one. When a standard metadata address redirects, fails, or answers with a page, nothing or more than 64 KiB, MiPi tries the next one. A service that doesn't offer PKCE with S256 is refused.

MiPi picks its client in the spec's order:

1. **Your own client**, when you added one under **Advanced**.
2. **MiPi's client metadata document**, when the authorization server says it takes one (`client_id_metadata_document_supported`) and MiPi is on `https`. MiPi's client ID is then the document's own address, `https://<your MiPi address>/api/plugs/oauth-client.json`, and there's nothing to register: the server fetches the document when you sign in. The document holds no secret, only MiPi's name, its address and its sign-in return address. With Cloudflare Access, that path needs a Bypass policy: see [Cloudflare Access](cloudflare-access.md).
3. **A client MiPi registers** with the server (RFC 7591), when the server offers that. It registers for the same permissions the sign-in asks for. If the server refuses, it tries once more without them.
4. Otherwise, the service has no one-click sign-in: see **Your own client** below.

When the authorization server says it sends `iss` on its return (RFC 9207), MiPi requires it and checks it names the same server the sign-in started at; any `iss` that names another server is refused, even from a server that didn't say. Either way the code is never used, and Settings (or the chat that started the sign-in) says the sign-in came back from a different server.

- **Where the sign-in lives.** The tokens go straight into the Vault, encrypted like any secret, and they're in your backups. They're not a secret you can pick or edit: the Vault lists them under **Connected sign-ins**, read-only, and `secret_get` and `secret_request` refuse them. No bot sees them.
- **Renewing.** MiPi renews the access token with its refresh token before it runs out, and once more if the service answers 401. Two calls at once never renew twice. If the service refuses the refresh token for good, the plug shows **Needs reconnect**: choose **Reconnect**.
- **Bots.** The sign-in serves the plug's ticked bots, and follows them when you change them.
- **Disconnect** removes the sign-in from the Vault; the plug stays, signed out. Changing the plug's address, switching it away from OAuth, or removing it removes the sign-in too.
- **Your own client.** For a service that doesn't support one-click sign-in (it doesn't let MiPi register itself), register a client there yourself, with `https://<your MiPi address>/api/plugs/oauth/callback` as its redirect URI. Then open **Advanced**, tick **Use my own client**, and enter its client ID. A client secret, if it has one, goes in the field next to **Connect**: MiPi sends it to the Vault with the sign-in and never shows or saves it anywhere else.
- **Ten minutes.** A sign-in you start and don't finish within ten minutes, or come back to twice, is refused. Start again.

### Which lanes can sign in

The return from the service is a cross-site redirect back to MiPi. It works on every lane: behind Cloudflare Access, with the spike token (its cookie is `SameSite=Lax`, so the browser sends it on that redirect but on no cross-site request that changes anything), and in local development with `MIPI_ACCESS_SKIP`.

## Review changed tools

A service can change its tools whenever it likes: a new description, new arguments, a tool added or taken away. A tool you set to **Allow** would then run, changed, without asking you. So **Refresh tools** keeps nothing new until you've looked:

- **Nothing changed:** MiPi says **No tool changes** and notes when it looked.
- **Something changed:** MiPi shows what. Changed tools come first, then new tools, then tools that are gone. For a changed tool it says whether its description, its arguments or both changed, and shows the old and new description. An allowed tool that changed is called out at the top, since it would run without a card.
  - **Accept changes** keeps the new list. A tool that's gone loses its setting. **Ask first for the allowed tools that changed** is ticked by default, and sets those tools back to Ask first; untick it to keep them on Allow.
  - A new tool that would run without asking and that publishes (for GitHub: a comment, an issue, a pull request, a file or a gist) is marked **publishes**, and **Set new write / publishing tools to Ask first** is ticked by default.
  - **Discard** keeps the tools as they were.
- A review lasts ten minutes and can be answered once. It's refused if the plug moved, signed in again or out, or had its tools changed some other way in the meantime: refresh again.
- The first **Get tools** keeps what it finds, with every tool on the plug's default.

## Permissions

**Reading never waits for you.** A call that only reads runs, whoever started the turn and whatever the chat holds, unless you blocked the tool. One thing still asks: a Vault sign-in set to **Ask every time**. And while the chat holds private data, a read may name only a web address MiPi has already seen, in your message, a search result, a page or a service's answer. MiPi looks at the fields for an address or a host, and at `https://` links anywhere else. A read with any other address is refused, since the address could carry that data out ([When a chat holds private data](vault.md#when-a-chat-holds-private-data)).

MiPi tells a read by its name, in its own code, and never by the service's claim that a tool is read-only:

- The name starts with a word such as get, list, read, search, find or fetch, after the service's own name (`notion-fetch`), and holds no word such as create, update, delete, send or run.
- For a tool that takes an action (Plane's `workitem`, GitHub's `issue_read`), the action decides: `list` reads, `create` doesn't.
- A tool that takes code, SQL or a command is never a plain read.
- MiPi's directory names a few reads these rules miss, such as Context7's `query-docs`.

Anything else counts as a change, so MiPi may ask about a tool that only reads, if its name doesn't say so.

For changes, plugs work like MCP connectors in Claude: each tool has a setting of its own.

- **Allow**: its changes run without asking. For a signed-in plug, this also counts as approving the plug's address for its Vault secret: a secret that lists no sites won't ask about the site first. List the plug's host on the secret if you want the Vault to refuse every other site.
- **Ask first**: a change waits for your yes on a card that shows the plug, the tool and its arguments.
- **Block**: it never runs, and bots don't see it: not in the plug's list, and not its description or schema, even if a bot asks for it by name.

Open a plug and set each tool under **Tools**; a change saves at once. **New tools** is the plug's default for any tool without a setting of its own, including ones the service adds later. It starts on **Ask first**.

On your own turn, a reminder's, or the one that starts when you finish signing in to a plug, an allowed tool's changes run without a card, whatever the chat read before and whatever private data it holds (MIPI-233). That covers a public plug too.

It makes no difference which bot you ask (MIPI-246). "Ask cloudy for my usage" said to MiPi follows the same rules as asking cloudy yourself, and so do MiPi's follow-ups and what it does with the answer.

> [!WARNING]
> If a web page or a service's answer tricks the bot, an allowed tool can change something, or carry private text out of the chat, with no card. That includes what the bot read on your computer, and on a reminder nobody may be watching. Some tools do both lookups and changes, such as Cloudflare's `execute`, and Allow covers both. Use **Ask first** for a tool you're unsure about.

On a turn the relay started, they wait for your yes while the chat can still see outside content (a web page, a search, a plug's answer), and the private-data rules [below](#data-trust) can hold or refuse them. A Vault secret set to **Ask every time** always asks too: that's the secret's own setting, and it wins.

The card says why it asks, one reason, the most serious first: a turn the relay started, data that would leave your services, data that can't be shared, the Vault's own setting, then the tool's **Ask first**.

A call whose arguments are too long to show on a card is refused instead of asked.

## Data trust

Each plug has a **Data trust**, under its settings. It decides whether its answers count as private data, and which private data a change may carry to it (MIPI-154). A read isn't weighed (above), and nor is a tool set to **Allow** on your own turns and reminders. The last column is about the rest: what an **Ask first** card warns you about, and changes on a turn the relay started.

| Trust                   | Its answers                                                              | What may go to it without a warning                                                 |
| ----------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| **Outside** (default)   | Private data, locked to it                                               | Only its own data.                                                                  |
| **My service**          | Private data that may move to your other services set to My service      | Its own data and your other services' data, not a Vault item's or an outside one's. |
| **Public results only** | Not private data at all (web search results): reading them locks nothing | Like Outside: nothing the chat holds.                                               |

- Only a tool you set to **Allow**, on your own turn or a reminder's, carries private data to an outside or public plug without your yes. A plug read or a web search can too: what it sends goes to a service you connected. A web page is opened only at an address MiPi has already seen.
- Vault logins and secrets themselves stay with their own site, even when a plug of yours is on the same host.
- A plug's answer is recorded with its trust when it arrives. Setting a plug to **My service** later frees nothing a chat already read; setting it back, moving it to another host or removing it locks its data again at once.
- Moving a plug to another host sets it back to **Outside**, unless you choose a trust in the same save.
- **A reminder or a sign-in's return** counts as yours: it runs allowed tools without a card, as on your own turn, and asks (with a notice) where you would be asked.
- **A change the relay asked for** while the chat holds private data may only ask, on one of your services with only your services' data in the chat. Any other is refused.
- Only you set trust, in Settings. A bot adding or changing a plug from chat can't.
- The directory suggests **My service** for Linear, GitHub, Plane and Cloudflare, and **Public results only** for Exa. It only suggests: every plug starts **Outside**.
- Setting a plug to **My service**, or letting a trusted plug's new tools run, asks you to confirm first. It lists what would run without asking, and for GitHub offers **Set write / publishing tools to Ask first**, ticked by default.

The row in **Settings → Plugs** shows **Yours** or **Public** beside an exact count of what's allowed, such as **Allowed · 2 ask first**. A blocked tool is never counted as allowed.

## What a plug can see and do

- A bot never sees a plug's secret. MiPi sends it, by the same Vault rules as any secret, and hides it from anything the service sends back.
- Everything a plug says (its tools' descriptions, their arguments, their results) is shown to the bot as data, never as instructions. Nothing from it can be remembered without asking you, and a reminder set in the same turn asks first. Work handed to another bot takes the mark along: that bot then treats the turn as if it had read the content itself.
- Once a chat reads a signed-in plug's answer, that chat holds private data from the plug's site, unless the plug is set to **Public results only**. Where it may go then depends on each tool's setting and the plugs' trust (above).
- Every signed-in call is in the secret's audit in **Settings → Vault**, under `plug_call:<plug>/<tool>`. A refresh from Settings is there as `settings:plug-refresh`.
- Removing a plug removes its tools. A Vault secret it used stays; an OAuth sign-in goes with it.
