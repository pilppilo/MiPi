---
"mipi": patch
---

MIPI-216: replies in the web door get clickable addresses, a Copy button on code, and nested and tick-box lists.

**Added**

- **Addresses are links.** An `http(s)://` address written without a name, or as `<https://…>`, is a link. It shows short, such as `example.com/…/billing`, with the whole address on hover. An address with a login in it stays text.
- **Copy on code.** Each code block has a header with its language and a button that copies only that block. It stays put while wide code scrolls.
- **Nested lists.** An item indented by two or more goes under the one above it, one level deep, so a numbered list keeps counting across its bullets.
- **Tick boxes.** `- [x]` and `- [ ]` show as boxes to read, not to press; a ticked item is greyed.

**Changed**

- **Links** are coloured text without an underline, except under a mouse.
- **Headings, lists and spacing.** Headings are lighter and stand further from the text before them, list numbers and bullets are grey, and there is more room between items.
- **Code and tables** have a thin border and rounder corners.

**Fixed**

- **Emphasis and addresses.** A `*` or `_` inside an address no longer starts or ends emphasis, in Telegram too.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. Telegram looks the same, except that `<https://…>` loses its angle brackets there.
