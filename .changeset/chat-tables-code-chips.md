---
"mipi": patch
---

MIPI-212: replies read better in the web door, above all on a phone. Markdown tables render as tables, short inline code no longer splits across lines, and the model is asked to shape replies for a chat.

**Added**

- **Tables.** The shared markdown parse (`src/lib/markdown.ts`) reads GFM tables: a header row, a delimiter row with a pipe and the same number of cells, and the rows under it, with each column's alignment. A table can follow a paragraph line directly. A pipe inside a code span or written as `\|` stays in its cell. Rows are padded or cut to the header's columns. Unlike GFM, a table ends at the first line without a pipe, since a model often writes its next sentence straight under one. While a reply streams, a table shows as text until its delimiter row arrives.
- **Table view.** The web transcript shows a table inside a sideways-scrolling region, so a wide one never widens the transcript. It fills the reply, wraps its cells first and scrolls only when the words can't fit.

**Changed**

- **Inline code.** Code of 24 characters or fewer never wraps, so `-pc-servers` can't split at its hyphen. Longer code may still break anywhere, and each line keeps its chip.
- **Reply shape.** The core preamble now says replies are read in a chat, often on a phone: lead with the answer, keep paragraphs short, prefer a short list to a long paragraph, use a table only to compare a few items on a few short columns, use backticks only for what the owner might copy, and write a link as a short name instead of a raw address. The preamble stays static; its new text changes the cached prompt prefix once.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. Telegram still shows a table as text (follow-up on MIPI-212).
