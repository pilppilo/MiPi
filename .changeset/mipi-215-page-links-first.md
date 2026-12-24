---
"mipi": patch
---

MIPI-215: `web_fetch` finds a link in the text of a very long page.

**Changed**

- The links the page reader gets start with those in the page's content. Links in menus, headers, footers and sidebars come after them, and links that only jump within the page come last. The limits are the same: 300 links and 20,000 characters.

**Fixed**

- On a page with long menus or a long table of contents, such as a Wikipedia article in many languages, those used up the list, and the reader said a link in the text wasn't there.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Not one-way.
