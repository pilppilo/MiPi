---
"mipi": patch
---

MIPI-115: fixes found by walking the Bitwarden login flow in a real browser on a phone-sized screen.

**Fixed**

- **Settings on a phone:** with four sections (Vault added in MIPI-114), the section tabs pushed the Settings sheet wider than the screen. Its left side, with the Vault switch, was cut off. The tabs now scroll sideways inside a sheet that fits the screen.
- **A new secret works for MiPi out of the box:** it starts as "Ask for approval" with MiPi ticked. Before, it started with no bot access and no bot ticked, so a saved login did nothing until both fields were found.
- **Bitwarden login order:** with a login provider, the form asks for the Provider and the Login first, then the name and site, which picking a login fills in. A picked login hides the optional account label, since the name already says whose it is.
- **The name stays put when the form rearranges:** switching the Provider, or ticking Replace value on a Bitwarden login, no longer clears a typed or filled-in name. An account label typed before switching to a picked login is no longer saved invisibly.

**Pi Durable**

- None.

**Migration**

- None.
