---
"mipi": patch
---

MIPI-118 follow-up, ahead of MIPI-154: under the egress lock (MIPI-119), the browser asks the owner with an approval card before opening, clicking or typing, as `web_fetch` does, instead of refusing until the chat is reset.

**Added**

- Nothing.

**Changed**

- `browser_open`, `browser_click` and `browser_type` take a `self` approval policy. In a chat that holds private data from a vault secret, site login or signed-in plug, each one parks on an approval card instead of refusing. Approve runs the step once; deny, or no answer within the deadline, runs nothing and tells the model so.
  - The card names the step: the host and path for an open (never the query, which is where data would ride), the ref for a click, and the typed text for a type, plus the hosts the chat holds private data from. Its reason says that a page's own scripts can send the data on, since the browser can't hold a page to one site the way `web_fetch` holds a redirect.
  - A step the card can't show in full (typing more than 2,000 characters of arguments) is refused instead of asked, so the owner sees every word they approve.
  - The tool's own checks still come first, so the owner is never asked about a step that can't run: an address `refusedUrl` refuses, or a lane with no browser.
  - Once woken from its card, a call reads the owner's answer first, as `web_search` does: a deny or no answer is reported as such even if a deploy changed the browser or MiPi's own hosts while the card waited. After an approve, the tool's own checks run again before it acts.
- Unchanged: only the owner's own turn may use the browser. A relay or bot message, a reminder or a plug's wake is still refused outright, with no card, locked or not. Reading the open page (snapshot, screenshot) still never asks. In a clean chat the three tools run without a card, as before.
- The browser tools stay on `main` only. Their approval policy would let `Profiles` compose them elsewhere, so the profile table now keeps them there alone, and `test/profiles.test.ts` checks it.

**Fixed**

- A chat that used signed-in plugs (such as GitHub, Cloudflare or Plane) could no longer open any page in the browser, even when the owner asked for it.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. No stored data changes. Rolling back makes the three tools refuse under the lock again.
