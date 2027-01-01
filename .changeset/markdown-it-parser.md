---
"mipi": patch
---

MIPI-221: markdown-it reads the markdown in replies, in place of MiPi's own parser, which kept needing one more exception.

**Changed**

- **The parser.** `src/lib/markdown.ts` turns markdown-it's tokens into the tree the web and Telegram already draw, and never uses its HTML. It starts from the `zero` preset with only the rules a chat needs. Links still go to `http(s)://` only, and HTML still shows as text.
- **Kept on purpose, against the standard rules:** a pipe inside code in a table stays in its cell, a table ends at a line without a pipe, a line or a table straight under a list ends it, `**Note:**text` is bold, and a backslash stays before anything that marks nothing (`C:\new`).

**Fixed**

- **Links** whose address has brackets, such as `[Foo](https://en.wikipedia.org/wiki/Foo_(bar))`.
- **Lists** nest as the standard says, so a sub-item under `1.` needs three spaces, not two. Those with a blank line between items stay one list, and a second line stays in its item.
- **Bold and italics** carry over a line's end, and code may hold a backtick when written with two around it.
- **Escapes** such as `\*` no longer show their backslash.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None.
