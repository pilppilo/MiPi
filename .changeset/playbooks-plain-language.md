---
"mipi": minor
---

MIPI-146: core and extension playbooks. Each bot now gets short guidance on using its tools well, and on talking about them like a person.

**Added**

- **Plain-language rule.** The core preamble tells the model to say what it did, found or needs in plain words, without tool names, argument fields, raw timestamps, approval-card or secret-storage mechanics, or message framing, unless the owner asks for technical details. The MIPI-95 `NO_SEND` rule is unchanged.
- **Bots playbook (core).** Shown only where bot tools are offered. MiPi, which has `create_bot`/`message_bot`, is told to do setup for another bot itself rather than delegate it, and to pass bot answers on in its own words. Wherever `create_cobot`/`message_cobot` are offered (MiPi and purpose bots), it is told when to start a cobot and how to report its results.
- **Extension playbooks.** New static sections for vault (check saved keys and logins first, ask which account, never ask for secrets in chat), reminders (one-off or repeating, a repeat schedules itself, confirm in plain local time), web fetch (relevant pages only, untrusted text, say plainly when a page can't be read) and history search (look earlier conversations up, no conversation IDs). Each is shown only where its tool is offered.

**Changed**

- **Plugs section rewritten.** It is split in two: the part every conversation with plugs gets (what plugs are, `plug_list`/`plug_schema`/`plug_call`), and a management part shown only where `plug_add` is offered, so cobots no longer read about adding or fixing plugs. The rule about connecting a plug for another bot goes only to MiPi (where `message_bot` is offered too), so purpose bots don't read it. The MIPI-95 and MIPI-144 rules are kept. The wording is about services, sign-in links and confirming, not HTTPS addresses, Vault header secrets or approval cards.
- **Web search section** tightened: search before asking the owner, read only relevant results, and summarize them with the links that matter.
- Every system prompt changes once, so each conversation's cached prompt prefix misses once on its first turn after the deploy. After that, prompts are the same bytes from turn to turn, as before.

**Pi Durable**

- No version change and no ledger change. The new sections follow pi-ledger L3: static, no time in them.

**Migration**

- None. No stored data changes.
