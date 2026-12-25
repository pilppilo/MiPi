---
"mipi": patch
---

MIPI-215: `web_fetch` finds a link in the text of a very long page.

**Changed**

- The links the page reader gets start with those in the page's content. Links in menus, headers, footers and sidebars come after them, and links that only jump within the page come last. The limits are the same: 300 links and 20,000 characters.
- A link longer than 2,048 characters is left out of that list. `web_fetch` and the browser open none that long.

**Fixed**

- On a page with long menus or a long table of contents, such as a Wikipedia article in many languages, those used up the list, and the reader said a link in the text wasn't there.
- A page with a very long `<base>` address can no longer fill MiPi's memory, or keep it busy for minutes, through its links.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Not one-way.
