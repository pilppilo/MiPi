# Plugs

Plugs connect MiPi's bots to remote services that speak MCP (the Model Context Protocol), such as Plane. You add a service's address once in **Settings → Plugs**, choose which bots may use it, and those bots can list its tools and call them.

> Plugs is new in alpha. Signing in with OAuth (Cloudflare, for example) comes in a later release.

## Add a plug

1. In **Settings → Plugs**, choose **Add plug**.
2. Give it a name and the service's MCP address, starting with `https://`. MiPi uses MCP's Streamable HTTP transport. A service that only offers the older HTTP+SSE transport is refused, with a message saying so.
3. Choose how MiPi signs in:
   - **Nothing**, for a public service.
   - **A Vault secret**, for a service that takes an API key in a header. Add the key in **Settings → Vault** first, as a secret sent the way the service expects (most take `Authorization: Bearer <key>`). The secret must allow `POST` to the plug's address, and its bots must include the bots that will use the plug. Headers that aren't secret, such as a workspace slug, go in **Other headers**; the header the secret itself goes in can't be one of them.
4. Tick the bots that may use it. MiPi is ticked by default. A cobot uses its bot's plugs; a side chat uses none.
5. Save, then open the plug and choose **Get tools**. MiPi asks the service which tools it offers and keeps that list. Choose **Refresh tools** when the service changes. MiPi reads up to 10 pages of a service's tool list and says so when it had more. A tool the service drops loses its setting, and a new address starts every tool on the default again.

### Plane

- Address: `https://mcp.plane.so/http/api-key/mcp`
- Sign in: a Vault secret holding a Plane personal access token (Workspace Settings → API tokens), sent as `Authorization: Bearer <token>`, for host `mcp.plane.so`, method `POST`.
- Other headers: `X-Workspace-slug: <your workspace slug>`.

Plane's tools each cover one kind of item and take an `action` argument (such as `list` or `create`).

## Permissions

Plugs work like MCP connectors in Claude: each tool has a setting of its own.

- **Allow**: the tool runs without asking. For a signed-in plug, this also counts as approving the plug's address for its Vault secret: a secret that lists no sites won't ask about the site first. List the plug's host on the secret if you want the Vault to refuse every other site.
- **Ask first**: it waits for your yes on a card that shows the plug, the tool and its arguments.
- **Block**: it never runs, and bots don't see it: not in the plug's list, and not its description or schema, even if a bot asks for it by name.

Open a plug and set each tool under **Tools**; a change saves at once. **New tools** is the plug's default for any tool without a setting of its own, including ones the service adds later. It starts on **Ask first**. MiPi never trusts a service's own claim that a tool is read-only.

An allowed tool runs whoever started the turn (you, a reminder, or another bot) and whatever the chat read before. Two things still ask:

- **Private data from another site.** If the chat holds data a signed-in service returned from another site, any plug call asks first, so that data can't leave by accident. This lasts until a fresh chat (`/new`).
- **A Vault secret set to Ask every time.** That's the secret's own setting, and it wins.

A call whose arguments are too long to show on a card is refused instead of asked.

## What a plug can see and do

- A bot never sees a plug's secret. MiPi sends it, by the same Vault rules as any secret, and hides it from anything the service sends back.
- Everything a plug says (its tools' descriptions, their arguments, their results) is shown to the bot as data, never as instructions. Nothing from it can be remembered without asking you, and other tools that act outside the chat (scheduling, messaging another bot) still ask after it.
- Once a chat reads a signed-in plug's answer, that chat holds private data from the plug's site: sending anything to another site asks you first.
- Every signed-in call is in the secret's audit in **Settings → Vault**, under `plug_call:<plug>/<tool>`. A refresh from Settings is there as `settings:plug-refresh`.
- Removing a plug removes its tools. The Vault secret it used stays.
