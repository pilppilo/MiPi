---
"mipi": minor
---

MIPI-117: the in-chat login card. When a bot needs to sign in to a website, it asks with a card in the web app, and you enter the login there.

**Added**

- **`vault_request_login`** (vault profile). A bot names the site, the purpose and the methods it needs, and the call waits for the owner. It refuses a locked vault, a call with no bot, and a site that isn't a plain host (paths, ports, user info, MiPi's own hosts and private addresses are refused).
- **Login card** in Chat and Workbench: the bot, the site (shown in its `xn--` form for international names), the purpose, and warnings when the chat read outside content before asking or the request didn't come from your own message. Username and password go straight to the vault endpoint (`sign_in`), never into the approval signal or the conversation. The bot gets only the login's ID and name.
- **Temporary logins.** With **Save to vault** unticked (the default), the login is encrypted in `app_vault_ephemeral` for this task only, at most 20 minutes, bound to the chat and the bot. It is refused in a later task, purged when the task ends or expires (the shared alarm wakes an idle agent to purge it), and never listed or exported.
- **Save to vault** adds a new login (never overwrites one) set to **Ask on first use**, or **Ask every time** under Advanced. The site joins **Approved sites** only after the first sign-in read succeeds.
- Signing in is the first-use approval: reads on that site go without asking for the rest of the task, until the bot reads other untrusted content after the card (a web page, or another secret's response). Its own GET or HEAD reads with that login on that site don't end it; a write does. Writes still ask.

**Changed**

- Telegram's notice for a login request points to the web app and says never to send a password in Telegram.
- `vault_request_secret` now tells bots to use `vault_request_login` for website logins, and the "needs a browser" message says MiPi has no browser turned on.
- A secret request carries `kind: "secret"`; a login request carries `kind: "login"`.

**Pi Durable**

- No version change and no ledger change. The approval describe context gains the turn's untrusted and not-from-owner facts through the existing seam.

**Migration**

- One new table, `app_vault_ephemeral`, made on open and skipped by export and restore. An older build ignores it, and its rows expire within 20 minutes. Saved logins use the MIPI-116 format. Not one-way beyond MIPI-116.
