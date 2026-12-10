---
"mipi": patch
---

MIPI-151: Exa in the plugs directory signs in with OAuth.

**Fixed**

- **Exa.** The directory's Exa entry was keyless (`https://mcp.exa.ai/mcp`, no sign-in). From Cloudflare Workers, keyless Exa answers 403: Exa refuses a keyless request from a network path it can't verify. The entry now points at `https://mcp.exa.ai/mcp?login`, which asks for Exa's OAuth sign-in, and MiPi registers itself with Exa's authorization server as it does for Cloudflare. Asking a bot to connect Exa now adds it with a sign-in link.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None in code. An Exa plug already added keyless keeps its address. To move it to `https://mcp.exa.ai/mcp?login` with OAuth, edit it in Settings → Plugs, or remove it and add it again (a bot can do this with `plug_remove` then `plug_add`). A bot's `plug_update` can switch the auth to OAuth but can't change the address.
