---
"mipi": minor
---

MIPI-132: search past messages from the web app, and jump to one.

**Added**

- **Search messages in `Ctrl/Cmd+K`.** With text typed, a **Search messages for "…"** row sits below the bots and chats; choosing it (Enter or a click) searches message text across MiPi, purpose bots, cobots and side chats, and archived ones too with **Include archived**. It runs only when asked, never as you type, and Enter on the top bot or chat still opens it. Each hit shows its chat, **You** for your own messages, an **Archived** tag, and the words around the match with the match marked. A quiet line says when there were more matches than shown, or when the search read as far back as it may (5,000 messages) and stopped.
- **Jump to a message.** Picking a hit opens its chat in Chat, from any space (an archived one read-only), at that message: it scrolls to the middle and is marked for a moment. A message far back loads with the 25 messages either side of it and a **Load missing messages** gap up to the newest; if the message is gone, the chat says so.
- **`history.search`** (capability, command and result): answered by core straight from the transcripts, with no model, no subagent and nothing added to the egress lock.

**Changed**

- History search moved into core (`src/agent/history-search.ts`), shared by the web app and the `history-search` extension, which keeps its tools, subagent, untrusted mark and egress-lock tainting. Searching is now fair across chats: MiPi first, then the newest chats, a page of each in turn, and every chat's newest page is read before the match cap stops it, so one long or busy chat can't hide a newer one; matches come back newest first, and a fork's search stops where its inherited history starts.
- A message's time stamp (`[speaker · time]`) is never searched, by the model's `search_conversations` too, so a name or a weekday no longer matches every message.
- `search_conversations` answers with `moreMatches` and `scanLimitHit` instead of `truncated`.

**Pi Durable**

- No version change. Ledger: L22 added (internals). A jump merges a window far below the live one into `ConversationTranscript`, relying on `merge` opening a gap up to the entries held; `test/contract.test.ts` checks the gap, `resume`, `fillGap` and a later live append.

**Migration**

- None.
