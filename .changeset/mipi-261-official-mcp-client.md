---
"mipi": minor
---

MIPI-261: Plugs run on the official MCP client (`@modelcontextprotocol/client` 2.6.0), so most fixes for a change in the MCP protocol come from updating it. Signing in stays MiPi's own code.

**Added**

- **MCP 2026-07-28.** Plugs speak the newest protocol with a server that has it. A first contact and each **Refresh tools** send one more request, to ask which protocol the server speaks.
- **Scopes at registration.** MiPi registers with a service for the same permissions its sign-in asks for, since some services hold a client to what it registered. A service that refuses gets one more try without them.
- **Consent for a lasting sign-in.** A sign-in that asks for `offline_access` also asks the service to show its consent page (`prompt=consent`), as some require before they give a refresh token.

**Changed**

- Only the protocol goes through the official client, used only in `src/extensions/optional/plugs/sdk/` (lint-enforced). Finding a service's sign-in, registering and building the sign-in link are MiPi's own. The client never sees a token or a client secret: the Vault still sends every signed-in request and exchanges and renews tokens itself. MiPi's own rules stay: no redirects, public https addresses only, PKCE with S256, capped answers, and nothing left open after a call.
- When a service says that a sign-in lacks permissions, the error says so and to reconnect the plug.
- A service that only signs in to apps on its own list (Namecheap) is refused with that reason, instead of opening a sign-in page that fails.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. Plugs, their tools and their sign-ins are stored as before.
