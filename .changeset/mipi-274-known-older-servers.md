---
"mipi": patch
---

MIPI-274: Plugs don't ask a known older MCP server for the newest protocol on every connection.

**Changed**

- **One request less.** When MiPi connects to a plug again, it goes by the MCP version the service spoke last. A service that spoke an older one is greeted that way at once, also after MiPi was idle.
- **Upgraded services are still found.** **Refresh tools** always asks from the start, which takes one more request, and saves the version it finds even while changed tools wait for your review. A service that turns the older greeting away is asked for the newest version right then, and MiPi remembers it after the first call that works.
- A new address or sign-in forgets the version. The next call that works notes it again.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. The version was stored before. A plug whose service was upgraded since its last kept tool list uses the older version until **Refresh tools**, or until the service turns it away.
