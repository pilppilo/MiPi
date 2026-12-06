# Using the Vault

The Vault holds what MiPi may use for you, in **Settings → Vault**: **Logins** for websites MiPi signs in to, and
**Secrets** for API keys and tokens. No bot ever sees a password or a secret: MiPi signs in or sends the key itself,
asks you first, and shows only the name and settings after saving. Your own logins, cards and notes go in the
**Vault** space instead, as Personal items that no bot can read ([Keep personal items](#keep-personal-items)).

The Vault works the same on Cloudflare and when MiPi runs locally, and needs nothing else: Bitwarden and other
sources are optional extras, off until you turn them on.

## Set up the lane key

1. In **Settings → Vault**, a locked Vault shows **Make a lane key**. Choose it, then **Copy**. The browser generates
   the key in the tab.
2. On Cloudflare: in the MiPi GitHub repository, go to **Settings → Environments → staging → Add environment secret**.
   Name it `MIPI_VAULT_KEY` and paste the key. For production, make a fresh key for the **production** environment.
   Running locally: put `MIPI_VAULT_KEY=<the key>` in `.dev.vars`.
3. Dismiss the key. After the lane deploys (or the local server restarts) with the key, reopen the Vault. Keep a secure
   copy of each lane key so you can restore its backups.

If the Vault is locked, its banner shows the reason. You can still edit names and access, revoke bots, inspect the
audit and delete items. Adding an item or replacing its value needs an open Vault. Follow the deployment guide when
changing the lane key for an existing vault. [Vault key rotation](deployment.md#the-vault-key).

## Model provider keys

Model provider API keys use the lane key configured above. MiPi uses provider keys for model requests, connection
tests and the OpenCode Go usage readout. Bot tools and the Vault item lists have no access to these keys. When there is no stored key or the Vault is
locked, MiPi can still use a provider key configured in the Worker's environment.

Use same-origin owner requests. Send `{"apiKey":"…"}` with `PUT /api/vault/providers/:id/key` to
save or replace a key, and `{}` with `POST /api/vault/providers/:id/test` to test the enabled provider.
The `PUT` body can include `expectedBaseUrl` with the saved custom endpoint or `null` when the
provider has no configured Base URL. If the saved endpoint differs, the request returns `400`
before writing the key. Omitting the field skips the endpoint check.
It can also include `expectedProvider` with the provider setting the caller last saw, or `null` when
there is no saved setting. If the saved setting differs, the request returns `400` with
`Provider settings changed. Reopen the editor.` before writing the key. The Models & Providers editor sends it so
a stale tab can't replace a key another tab just saved.
`DELETE /api/vault/providers/:id/key` takes no body. It can remove an unreadable credential during
locked Vault recovery. Saving or replacing a key requires an open Vault.

## Add a login

Choose **Add login** and enter the site (one host name, such as `forum.example.com`, or paste its address), the
username and the password. That's all most sites need. **Name** is optional and defaults to the site. It is what bots
see, never the username. Two logins for one site must have different names (such as "Reddit (personal)" and "Reddit
(work)"), so the assistant can ask which one to use. Avoid putting an email address in a name.

A login's password can be any length the site allows (MIPI-109). A password shorter than 8 characters is easier to
guess, and the form warns you about it. MiPi hides a short password in responses only where it stands alone, not where
it is part of a longer word.

When a bot uses the site, MiPi signs in itself through the site's login form, keeps the session in memory, and sends
it with the bot's requests. If the site signs MiPi out (a redirect to the login page, a 401, or a 403 on a read), MiPi
signs in again once and retries. A change the site answers with 403 is shown to the bot as it is, and never sent twice.
After a restart it signs in again on first use. Neither the bot nor you ever see the password or a session cookie:
responses are scrubbed of both. Editing or deleting a login ends its session.

By default MiPi loads `https://<site>/login`, posts the form back to the same address with the fields `username` and
`password`, and counts the sign-in as working when the site answers without an error and sets a cookie. Open
**Advanced → How the site signs in** when a site differs:

- **Login page** and **Form address**: where the form is, and where it is posted.
- **Username field** and **Password field**: the form's field names.
- **CSRF token from**: a hidden input on the login page, or a cookie, and whether it goes back as a form field or a
  header.
- **Session cookie**: the cookie the site sets once you're signed in. Naming it makes the check exact.

Some sites can't be signed in to this way. When the login asks for a CAPTCHA, a second factor (2FA) or a bot check,
or needs JavaScript, MiPi refuses with that reason instead of trying to get past it. Those sites need a real browser,
which will come as an optional extension (MIPI-118).

## Add a secret

Choose **Add secret**, give it a name, an optional description of what it's for, and its value (at least 8
characters). By default MiPi sends it as `Authorization: Bearer <value>`, to any site, asking you before the first use
on each one. Open **Advanced** to:

- list the **Sites** it may go to (then it never goes anywhere else),
- change the **Header** and its **template**, with `{}` where the value goes (such as `X-API-Key` and `{}`),
- allow other **HTTP methods** (GET only by default), limit **path prefixes** (whole segments: `/projects` matches
  `/projects/1`, not `/projectsx`), or set a **port**.

MiPi never puts a secret in a URL, and checks every redirect hop: a secret is never sent to another site, even by a
redirect.

## Change a login or a secret

Press **Edit** on its card. Use **Replace password** or **Replace value** to rotate it: the input opens blank, and the
item keeps its ID, its access and its audit. **Delete** removes it and keeps its audit on the server.

A login stays a login and a secret stays a secret (MIPI-116): a password is never sent as a header, and a token is
never typed into a login form. To change kind, add a new item and delete the old one.

## Who may use it, and when

Each item's **Advanced** section says which bots may use it (MiPi only, by default; a bot's side chats inherit its
grants) and when MiPi asks you:

- **Ask on first use** (the default): MiPi asks the first time on each site. Once you approve a read that you started
  and that followed nothing untrusted, later reads like that (GET and HEAD) on that site go without asking. An approval
  in a reminder, a relayed message or after untrusted content counts for that one request only. Nothing is remembered
  if the request is refused before it is sent. **Approved sites** lists them; untick one to be asked again.
- **Ask every time**: MiPi asks before every use. Items saved before MIPI-116 with "Ask for approval" keep this.
- **Allow reads without asking**: reads on the item's listed sites go without asking. It needs listed sites.
- **No bot access**: nobody may use it until you allow a bot.

Whatever you choose, changes (POST, PUT, PATCH and DELETE) always ask, and so does any use in a turn that came from a
reminder, the relay or another bot, or after MiPi read untrusted content such as a web page. If you deny a request or
leave it unanswered for 24 hours, MiPi skips it. MiPi checks the current settings again after you approve. An optional
**Expires** time stops the item working from then on.

## Keep a secret in Bitwarden

This is optional. Once Bitwarden Secrets Manager is set up for the lane ([setup](deployment.md#bitwarden-optional)) and
turned on in **Settings → Vault → Optional sources**, **Add secret** shows **Comes from**. Pick **Bitwarden** and
enter the secret's UUID as its reference (in Bitwarden, the secret's **⋮ → Copy secret UUID**). The machine account
must be able to read the project that holds it.

MiPi stores only the UUID. Each time a bot uses the secret, after its settings and any approval, MiPi reads the value
from Bitwarden for that one request, then forgets it. Rotate the value in Bitwarden; nothing changes in MiPi. If
Bitwarden can't answer, the request refuses with the reason and never falls back to anything else. Turned off, every
item that comes from it refuses, before anything is asked, until you turn it back on. You can still edit such an
item, and **Replace** moves it to a value typed here. A lane that already used Bitwarden Secrets Manager before
MIPI-116 had it turned on once, automatically, so nothing stopped working.

## Keep a login in Bitwarden Password Manager

This is optional: MiPi's own Vault keeps a username and password too. Once **Bitwarden logins** is turned on in
**Settings → Vault → Optional sources** and connected there
([setup](deployment.md#bitwarden-password-manager-logins-optional)), a login can take both its username and its
password from a login in Bitwarden **Password Manager** (MIPI-112). In **Add login**, set **Comes from** to **Bitwarden
logins** and choose the login from the list (MIPI-114). The list shows each login the MiPi Bitwarden account can see by
its name and username, never a password. Picking one fills in the site and the name when they are empty. There is no
ID to copy, and you don't need to type the username: the **Account label** is only for telling accounts apart.

Each time MiPi signs in, it reads the item's username and password from Bitwarden, then forgets them. Change either in
Bitwarden and the next sign-in uses the new one. If Bitwarden can't answer, or the item isn't a login, is in the trash
or has no username or password, the sign-in refuses with that reason.

**Disconnect** deletes MiPi's stored connection and clears it from memory, but it doesn't revoke it: the backups taken
before each deploy still hold it, encrypted under the lane key. To revoke MiPi's access, rotate the MiPi account's API
key in Bitwarden too ([details](deployment.md#bitwarden-password-manager-logins-optional)).

MiPi signs in only to a site the item is for: one of the item's **Website** entries must be the login's site, or a
parent of it (an item for `reddit.com` also covers `www.reddit.com` and `old.reddit.com`, unless its match detection
is set to **Host**, **Exact** or **Starts with**, which count that host alone). An item for a sibling subdomain alone
doesn't count: one saved with only `old.reddit.com` isn't for `www.reddit.com`. Bitwarden itself would match it, using
a list of public suffixes MiPi doesn't carry, and guessing without that list could match a whole country domain such
as `co.uk`. Add the site's own address, or the bare domain, to the item's **Website** entries. Entries set to
**Regular expression** or **Never** don't count. Otherwise the sign-in refuses and says which address to add, so a
wrong item never sends one site's password to another. An item with **Master password re-prompt** on refuses too,
since MiPi can't answer that prompt. **Bitwarden logins** holds logins only, so it isn't offered for secrets.

## How the assistant uses them

The assistant can list the names and sites of the items granted to its bot. It never sees a login's username or
password: the login's name tells several accounts on one site apart (MIPI-116). A secret with no listed sites shows as "any",
since you approve each new site.

If more than one login could be for the site, and you didn't say which account, the assistant asks you which one to
use before it signs in. For example, with two Reddit logins, "Sign in to Reddit" gets a question naming both logins.
Name the login in your message to skip the question. The username isn't treated as a secret in pages: MiPi doesn't hide
it in page text, where a handle or an email address is ordinary content.

Open MiPi on the web to answer an approval request. The card shows the item's name, the HTTP method and the
destination site and path. For a login, the card also shows the account's username, for example **Use Reddit (alice)
for GET www.reddit.com/…**, so you can catch the wrong account before anything runs. Secrets also show the header the value goes
in. Under **Ask on first use**, for a site not yet approved, the card says that approving also lets later reads there go
without asking. For a secret that lists no sites, a site you haven't approved for it opens the card with **New site for
<name>: <host>**, so a look-alike address such as `api.github.com.evil.example` stands out.

## When a bot needs a secret

A bot can ask for a missing API key or token. Open the request in Chat or Workbench and enter the value in the masked
field. The card warns you when the chat read outside content, such as a web page, before asking, or when the request
came from a reminder, the relay or another bot. Review the requesting bot, site, methods and header before saving. Telegram points you to MiPi on the web.
Always enter the value in the card, never in chat.

- **Save & continue** stores the secret and gives the waiting bot its ID. It is set to **Ask on first use**, and saving
  it counts as your approval for the site the bot asked about (or the site you set on the card) when the secret may
  read. If the card warns that the chat read outside content or the request didn't start with your message, saving
  approves only the call that is waiting, and the site isn't remembered. You can choose **Ask every time** instead, or
  allow reads without asking if you select only GET or HEAD.
- **Save locked** stores the secret with no bot access and ends the request. Set its access in Settings → Vault when
  you're ready to use it.
- **Deny** ends the request without saving a secret.

## When a bot needs a login

For a website you sign in to, the bot asks for a login with a card in Chat or Workbench (MIPI-117). The card shows the
requesting bot, the site, the purpose and the methods it wants. A site with international characters shows in its plain
`xn--` form, and a warning appears when the chat read outside content (such as a web page) before asking, or when the
request didn't start from your own message. Enter the login only if you expected the sign-in. Telegram only points you
to MiPi on the web; never send a password in Telegram.

- **Sign in** with **Save to vault** unticked (the default) keeps the login encrypted for this task only, at most 20
  minutes, and never lists it in Settings → Vault or puts it in a backup. It ends when the task ends.
- With **Save to vault** ticked, MiPi adds a new login (it never replaces one) set to **Ask on first use**, or **Ask
  every time** under **Advanced**. Give it a name of its own if you already have a login for that site. The site is
  remembered under **Approved sites** only after the first sign-in read works.
- Either way, signing in is your approval for the bot's first read on that site, as long as it reads no outside
  content (such as a web page) in between. Every later read asks, since a page it read could try to steer it, and so
  does every change (`POST` and other writes). If the card warns you (the chat read outside content before asking, or
  the request came from a reminder, the relay or another bot), signing in approves no read: the first read asks too.
  You can untick any change the bot asked for. Scoped reads and a lock on sending logged-in data elsewhere are planned
  next.
- **Deny** ends the request without saving anything.

If the site needs a real browser to sign in (a CAPTCHA or a script-only form) and no browser is turned on, the bot says
so plainly instead of trying.

## Check how an item was used

Each card shows its latest use, or **Never used**. Choose **View audit** to see the calling bot, tool, HTTP method,
destination, decision and status or reason. The audit lists newest entries first and omits URL query strings.

## Keep personal items

Open the **Vault** space for your own logins, payment cards, contacts and notes. Choose a passphrase of at least 12 characters and confirm it.
Copy the recovery key somewhere safe before finishing setup. The browser shows it once.

Use your passphrase to unlock on any device signed in to MiPi. **Use recovery key** lets you set a new passphrase
if you forget the old one. You can also change the passphrase while unlocked. Both flows keep your existing items.
If you lose both the passphrase and the recovery key, your items cannot be recovered, even from a backup.

Your browser encrypts names, hints and fields before saving. The server syncs encrypted items, their categories
and timestamps. Personal items are never available to MiPi's tools. You can search your items while the vault is
unlocked, reveal or copy sensitive fields, and lock it at any time. The vault also locks after 15 minutes of
inactivity or when you leave the page.

MiPi serves the JavaScript that opens the vault. A compromised Worker could serve altered code that captures a
passphrase or vault contents. The page's Content Security Policy limits injected scripts. Subresource Integrity
cannot protect against a Worker that controls both the page and its integrity hashes.
