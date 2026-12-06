---
"mipi": minor
---

MIPI-117: the in-chat login card. When a bot needs to sign in to a website, it asks with a card in the web app, and you enter the login there.

**Added**

- **`vault_request_login`** (vault profile). A bot names the site, the purpose and the methods it needs, and the call waits for the owner. It refuses a locked vault, a call with no bot, and a site that isn't a plain host (paths, ports, user info, MiPi's own hosts and private addresses are refused).
- **Login card** in Chat and Workbench: the bot, the site (shown in its `xn--` form for international names), the purpose, and warnings when the chat read outside content before asking or the request didn't come from your own message. Username and password go straight to the vault endpoint (`sign_in`), never into the approval signal or the conversation. The bot gets only the login's ID and name.
- **Temporary logins.** With **Save to vault** unticked (the default), the login is encrypted in `app_vault_ephemeral` for this task only, at most 20 minutes, bound to the chat and the bot. It is refused in a later task, purged when the task ends or expires (the shared alarm wakes an idle agent to purge it), and never listed or exported.
- **Save to vault** adds a new login (never overwrites one) set to **Ask on first use**, or **Ask every time** under Advanced. The site joins **Approved sites** only after the first sign-in read succeeds.
- Signing in is the approval for the first read on that site, if nothing untrusted was read in between. A card that shows a warning (the chat read outside content before asking, or the request came from a reminder, the relay or another bot) approves no read: the login is kept, and the first read asks like any other. Every later read asks, since a page it read is untrusted, and writes always ask.
- The card lists each change the bot asked for (POST, PUT, PATCH, DELETE) as a tick box. Untick one and the login never gets it; reads the bot asked for stay, and the endpoint refuses anything the bot didn't ask for. A card with no read says signing in approves nothing yet.

**Changed**

- Telegram's notice for a login request points to the web app and says never to send a password in Telegram.
- `vault_request_login`'s description says the sign-in covers only the first read.
- `vault_request_secret` now tells bots to use `vault_request_login` for website logins, and the "needs a browser" message says MiPi has no browser turned on.
- A secret request carries `kind: "secret"`; a login request carries `kind: "login"`.

**Fixed**

- Temporary logins and card grants are now deleted when their task ends. A sweep that found nothing used to leave the sweeper stuck, so they lasted until their 20-minute expiry.
- A relay or bot message, or a reminder, that joins the run after a login card ends what the card covers, so the first signed-in read asks again.
- A login that shares its name with another for the same site gets no free read from a card.

**Pi Durable**

- No version change and no ledger change. The approval describe context's turn facts (added in MIPI-116) now also feed the login card.

**Migration**

- One new table, `app_vault_ephemeral`, made on open and skipped by export and restore. Saved logins use the MIPI-116 format. Not one-way beyond MIPI-116.
- **Rolling back:** an older build doesn't know the table. It never purges its rows and its exports include them, so a temporary login (encrypted with the lane's data key) entered just before a rollback stays in storage and in later backups. Before rolling back, wait until no login card is open and every task that used a temporary login has ended (at most 20 minutes), so the table is empty.
- A login card's request travels in the approval's new `loginRequest` field, so a web tab still running an older client ignores it instead of disconnecting, and this client reads a secret request with no `kind` from an older agent.
