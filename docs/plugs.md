# Plugs

Plugs connect MiPi's bots to remote services that speak MCP (the Model Context Protocol), such as Plane. You add a service's address once in **Settings → Plugs**, choose which bots may use it, and those bots can list its tools and call them.

> Plugs is new in alpha. Signing in with OAuth (Cloudflare, for example) and allow rules for single tools come in later releases.

## Add a plug

1. In **Settings → Plugs**, choose **Add plug**.
2. Give it a name and the service's MCP address, starting with `https://`. MiPi uses MCP's Streamable HTTP transport. A service that only offers the older HTTP+SSE transport is refused, with a message saying so.
3. Choose how MiPi signs in:
   - **Nothing**, for a public service.
   - **A Vault secret**, for a service that takes an API key in a header. Add the key in **Settings → Vault** first, as a secret sent the way the service expects (most take `Authorization: Bearer <key>`). The secret must allow `POST` to the plug's address, and its bots must include the bots that will use the plug. Headers that aren't secret, such as a workspace slug, go in **Other headers**.
4. Tick the bots that may use it. MiPi is ticked by default. A cobot uses its bot's plugs; a side chat uses none.
5. Save, then open the plug and choose **Get tools**. MiPi asks the service which tools it offers and keeps that list. Choose **Refresh tools** when the service changes.

### Plane

- Address: `https://mcp.plane.so/http/api-key/mcp`
- Sign in: a Vault secret holding a Plane personal access token (Workspace Settings → API tokens), sent as `Authorization: Bearer <token>`, for host `mcp.plane.so`, method `POST`.
- Other headers: `X-Workspace-slug: <your workspace slug>`.

Plane's tools each cover one kind of item and take an `action` argument (such as `list` or `create`).

## When MiPi asks you

A plug call can change things in another service, so it asks you first, on one card that shows the plug, the tool and its arguments. Under **Permission**, a plug set to **Allow every tool** lets its calls go without asking, but only when **Plug calls** at the top of Settings → Plugs is set to **Use each plug's setting**.

Even then, a call asks you when:

- the chat has read outside content: a web page, a secret's response, or anything a plug said, since the last fresh chat (`/new`);
- the turn didn't start with your message (a reminder, the relay, or another bot);
- the chat holds private data from another site.

A call whose arguments are too long to show on a card is refused instead of asked. A secret set to **Ask every time** always asks.

## What a plug can see and do

- A bot never sees a plug's secret. MiPi sends it, by the same Vault rules as any secret, and hides it from anything the service sends back.
- Everything a plug says (its tools' descriptions, their arguments, their results) is shown to the bot as data, never as instructions. Nothing from it can be remembered without asking you.
- Once a chat reads a signed-in plug's answer, that chat holds private data from the plug's site: sending anything to another site asks you first.
- Every signed-in call is in the secret's audit in **Settings → Vault**, under `plug_call:<plug>/<tool>`. A refresh from Settings is there as `settings:plug-refresh`.
- Removing a plug removes its tools. The Vault secret it used stays.
