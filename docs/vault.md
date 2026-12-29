# Using the Vault

The Vault holds what MiPi may use for you, in **Settings → Vault**: **Logins** for websites MiPi signs in to, and
**Secrets** for API keys and tokens. No bot ever sees a password or a secret: MiPi signs in or sends the key itself,
asks you first, and shows only the name and settings after saving. If you used the old passphrase vault, open
[Move your old personal items](#move-your-old-personal-items) in Settings → Vault.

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
or needs JavaScript, MiPi refuses with that reason instead of trying to get past it. Before it sends your password,
MiPi loads the configured login page and looks for a password field inside a sign-in form. If the page is missing,
redirects to a sign-in provider, or lacks a password field (for example, a username-first sign-in), MiPi stops before
sending the form. Those sites need a real browser: see [Signing in in the browser](#signing-in-in-the-browser). A redirect to
an address MiPi would never fetch (plain `http`, an IP address, a local name, or MiPi's own address) is refused
outright instead, both from the login page and after the form is sent. A login with no configured page still submits
the form directly. MiPi remembers a form sign-in once a read confirms it worked.

A login can also be marked as a browser login: it has no password, and you sign in yourself in the browser (single
sign-on, a passkey). MiPi never signs in with one: it asks you to sign in in the Browser instead. In Settings → Vault
you can edit its name and access or delete it.

### Signing in in the browser

Where MiPi's cloud browser is on (Settings → Browser), MiPi can sign in to a site there with a login from the Vault
(`browser_sign_in`). It opens the site's sign-in page, and MiPi types the login's username and password into the page's
own form and sends it. The password goes from the Vault straight to the browser: the assistant never sees it, and
nothing keeps it. A page that shows two steps (the username, then the password) is filled in both. If the site asks
for a code, a CAPTCHA, a passkey or another sign-in, MiPi asks you to do that step in the Browser.

- **The approval card names the site and page.** MiPi reads the page before signing in, so the sign-in asks you every
  time, and approving it doesn't remember the site. If you put the Browser on the sign-in page yourself and MiPi read
  nothing, the login's access setting applies as for any other use.
- **Approval is for that page.** If the page, the tab or the browser changed, or you took the Browser over, while the
  card waited, MiPi types nothing and says so.
- **MiPi types only into the right fields.** It types only on the login's own site, over `https`, and a password only
  into a password field. It checks the page and the field again just before typing, and stops if the page moved, the
  field changed or something else took the focus.
- **The password stays hidden afterwards.** Until the page changes, MiPi's reads of it hide what was typed in its
  fields, and it won't take a screenshot if the password could show (a "Show password" button, say).
- **Your browsing stays your choice.** A sign-in doesn't put the chat under the egress lock, so MiPi browses the
  signed-in site without a card for each step. A page it reads there could ask it to open another site; check what it
  does while signed in.

Every sign-in is in the login's audit history, as `browser_sign_in`.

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

Each item's **Advanced** section says which bots may use it (MiPi only, by default; the cobots a bot makes inherit its
grants, and your side chats never use the Vault) and when MiPi asks you:

- **Ask on first use** (the default): MiPi asks the first time on each site. Once you approve a read that you started
  and that followed nothing untrusted, later reads like that (GET and HEAD) on that site go without asking. An approval
  in a reminder, a relayed message or after untrusted content counts for that one request only. Nothing is remembered
  if the request is refused before it is sent. **Approved sites** lists them; untick one to be asked again.
- **Ask every time**: MiPi asks before every use. Items saved before MIPI-116 with "Ask for approval" keep this.
- **Allow reads without asking**: reads on the item's listed sites go without asking. It needs listed sites.
- **No bot access**: nobody may use it until you allow a bot.

Whatever you choose, changes (POST, PUT, PATCH and DELETE) always ask, except a call to a plug tool you set to Allow
([Plugs](plugs.md); never under **Ask every time**, nor to carry private data to another site on a turn the relay started), and a plug call that
only reads, which asks only under **Ask every time**. That Allow
counts as your approval of the plug's address, so a secret that lists no sites doesn't ask for it as a new site first. A plug call that only reads doesn't either:
you approved that address when you connected the plug. Any other use
asks in a turn that came from a
reminder or the relay, also through another bot, or in a chat where MiPi can still see untrusted content: a web page, or the
response to an earlier secret request, read in this turn or an earlier one. In a bot's chat, MiPi's own included, that doesn't end:
compaction doesn't clear it, since the summary is written from that content. A new side chat (`/new`) starts without it,
but can't use the Vault. So with
**Allow reads without asking** or an approved site, the first read in a chat goes without asking and later reads in that
chat ask. If you deny a request or
leave it unanswered for 24 hours, MiPi skips it. MiPi checks the current settings again after you approve. An optional
**Expires** time stops the item working from then on.

## Keep a login in Bitwarden Password Manager

This is optional: MiPi's own Vault keeps a username and password too. Once **Bitwarden** is turned on in
**Settings → Vault → Optional sources** and connected there
([setup](deployment.md#bitwarden-optional)), a login can take both its username and its
password from a login in Bitwarden **Password Manager** (MIPI-112). In **Add login**, set **Comes from** to **Bitwarden** and choose the login from the list (MIPI-114). The list shows each login the MiPi Bitwarden account can see by
its name and username, never a password. Picking one fills in the site and the name when they are empty. There is no
ID to copy, and you don't need to type the username: the **Account label** is only for telling accounts apart.

Each time MiPi signs in, it reads the item's username and password from Bitwarden, then forgets them. Change either in
Bitwarden and the next sign-in uses the new one. If Bitwarden can't answer, or the item isn't a login, is in the trash
or has no username or password, the sign-in refuses with that reason.

**Disconnect** deletes MiPi's stored connection and clears it from memory, but it doesn't revoke it: the backups taken
before each deploy still hold it, encrypted under the lane key. To revoke MiPi's access, rotate the MiPi account's API
key in Bitwarden too ([details](deployment.md#bitwarden-optional)).

MiPi signs in only to a site the item is for: one of the item's **Website** entries must be the login's site, or a
parent of it (an item for `reddit.com` also covers `www.reddit.com` and `old.reddit.com`, unless its match detection
is set to **Host**, **Exact** or **Starts with**, which count that host alone). An item for a sibling subdomain alone
doesn't count: one saved with only `old.reddit.com` isn't for `www.reddit.com`. Bitwarden itself would match it, using
a list of public suffixes MiPi doesn't carry, and guessing without that list could match a whole country domain such
as `co.uk`. Add the site's own address, or the bare domain, to the item's **Website** entries. Entries set to
**Regular expression** or **Never** don't count. Otherwise the sign-in refuses and says which address to add, so a
wrong item never sends one site's password to another. An item with **Master password re-prompt** on refuses too,
since MiPi can't answer that prompt, and isn't listed to pick.

## Keep a secret in Bitwarden Password Manager

The same **Bitwarden** source and connection also supply API keys and tokens (MIPI-125). In Bitwarden, make a **Secure
note** in the collection MiPi can see, and put only the key or token in its notes, on one line. In MiPi's **Add
secret**, set **Comes from** to **Bitwarden** and choose the note by name. The list never opens a note's text.

MiPi reads the note each time it uses the secret, then forgets it, so a key changed in Bitwarden is used next time.
Sites, approvals, hiding the value in responses and the audit work as for a secret typed in MiPi. A note has no website
of its own, so list the **Sites** it may go to under **Advanced**, or MiPi asks before its first use on each.

- Spaces and line breaks around the key are ignored. A line break inside is refused: MiPi never guesses which line is
  the key.
- Notes with no text or with **Master password re-prompt** on aren't listed. If a note changes to that later, or goes to
  the trash, its secret refuses with the reason.
- Keep notes in the shared collection. Bitwarden can store an account's own items in a newer format MiPi can't read.
- Keep long notes out of that collection. MiPi reads at most 256 KB when it lists items, and Bitwarden sends every
  note's text with the list, so about a dozen very long notes stop both lists from loading.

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

## When a chat holds private data

Once a chat has read a response through a secret or a login (a saved one, or one entered on a card), MiPi remembers
which sites that data came from, for as long as that chat goes on, across turns and compaction. In a bot's chat, MiPi's
own included, that doesn't end; a new side chat (`/new`) starts without it. While a chat holds such data, MiPi guards everything that could carry the data somewhere else (MIPI-119).

It never asks you about a web page. An address can hold data, so a bot may open only **an address MiPi has already
seen** (MIPI-202): one from your own message or a reminder, a search result, a page it read, or the answer of a plug or
a Vault request. The front page of a site seen that way counts too. Any other address is refused, and the bot searches
for the page or asks you for the link. Addresses it wrote itself don't count, also when a service repeats them, and nor
does a site such as `docs.example.com` that only the bot brought up, whatever page of it the service names. The same
goes for opening a page in the browser.

A plug call that only reads can hand an address to a service, so MiPi checks its arguments too: every field for a web
address or a host, by its name (`url`, `domain`) or by the format the tool gives for it, and every `https://` link
anywhere else. In a field for a host a plain name such as `github.com` passes, and `docs.example.com` or an IP address
only if MiPi has seen it. Other text, such as a search or a file's path, is never refused for looking like an address.

It asks you first before:

- **A secret or login on another site** than the ones the chat holds data from, even one set to **Allow reads without
  asking** or a site you approved.
- **A plug call that changes something**, unless you set its tool to **Allow** ([Plugs](plugs.md#permissions)). An
  allowed tool runs without asking on your own turns and reminders, and can carry the data out, unless its Vault sign-in
  is set to **Ask every time**. On a turn the relay started it is held or refused. A call that only reads
  goes without asking, and so does a web search.
- **Typing into a page in the browser**, with the text on the card. Clicking doesn't ask: it sends only what the page
  already holds.

Reminders, memory and work for a bot don't ask for private data alone when you ask for them yourself (MIPI-224): the
sites go along with the work, as below. In a turn that came from the relay, also through another bot, they are refused.
Work you ask one bot to pass to another counts as yours (MIPI-246): the Vault treats it as if you had asked that bot.

Reminders and memory do ask when **the same turn** read outside content, such as a web page, a search or a plug's answer. Making a bot,
connecting a door and archiving a bot are refused in such a turn; ask again in a new message, after the answer, and it
works. A page or an answer read in an earlier turn doesn't count. Work for another bot
never asks; it takes the mark along, and that bot then acts as if it had read the content itself. An earlier page is still in the bot's
context, though, and could steer a later turn into a reminder, a lesson or a message to a bot that you didn't ask for.
You can delete a lesson again and archive a bot, but a reminder can't be canceled yet (MIPI-192). Web addresses, plug changes, the Vault and your computers keep their own rules.

The data travels with the text: a bot you message holds what the sending chat holds, a bot's answer brings back what
its chat holds (and whether it read a web page, which then counts as one read in the receiving chat), a history search
takes on what each chat it matched holds, and a fork starts with its parent's. A chat that never read a secret's
response opens any address.

What this doesn't stop: a page can offer many links, and which one a bot opens can give a little away. And a bot could
put an address together in several edits through a plug tool you set to **Allow**, then read it back. Keep such tools on
**Ask first** if that matters to you. In a plug read, an address written without `https://`, or encoded, in a field that
isn't for one goes through. If a plug has a tool that opens whatever address it finds in a plain text field, and doesn't
say so in that field's format, set that tool to **Block**.

## When a bot needs a secret

A bot can ask for a missing API key or token. Open the request in Chat or Workbench and enter the value in the masked
field. The card warns you when the chat read outside content, such as a web page, before asking, or when the request
came from a reminder or the relay, also through another bot. Review the requesting bot, site, methods and header before saving. Telegram points you to MiPi on the web.
Always enter the value in the card, never in chat.

- **Save and continue** stores the secret and gives the waiting bot its ID. It is set to **Ask on first use**, and saving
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

- **Sign in** with **Save to Vault** unticked (the default) keeps the login encrypted for this task only, at most 20
  minutes, and never lists it in Settings → Vault or puts it in a backup. It ends when the task ends.
- With **Save to Vault** ticked, MiPi adds a new login (it never replaces one) set to **Ask on first use**, or **Ask
  every time** beside **MiPi asks**. Give it a name of its own if you already have a login for that site. The site is
  remembered under **Approved sites** only after the first sign-in read works.
- Either way, signing in is your approval for the bot's first read on that site, as long as it reads no outside
  content (such as a web page) in between. Every later read asks, since a page it read could try to steer it, and so
  does every change (`POST` and other writes). If the card warns you (the chat read outside content before asking, or
  the request came from a reminder or the relay, also through another bot), signing in approves no read: the first read asks too.
  You can untick any change the bot asked for. Once the bot read data with a login, sending it anywhere else asks
  you first (see [When a chat holds private data](#when-a-chat-holds-private-data)).
- **Allowed read paths (MIPI-119):** the bot can name up to 8 paths it needs, such as `/inbox` or `/messages/*` (a path
  ending in `/*` covers everything under it, on whole path segments). The card lists them under **Allowed read paths**,
  and signing in on an unwarned card then lets the bot read those paths for this task without asking again, until it
  reads anything else (a web page, or a path outside the list). A read outside the paths asks, every change asks, and a
  redirect that leaves the paths is refused. The paths belong to this task only: a saved login never keeps them. A card
  with no paths approves just the first read, as above.
- **Deny** ends the request without saving anything.

If the site needs a real browser to sign in (a CAPTCHA or a script-only form), the bot signs in in the browser where
it is on ([Signing in in the browser](#signing-in-in-the-browser)), and otherwise says so plainly instead of trying.

## Connected sign-ins

A plug that signs in with OAuth (see [Plugs](plugs.md#sign-in-with-oauth)) keeps its tokens in the Vault, encrypted under the lane key like every secret, and in every backup. The Vault lists them under **Connected sign-ins**, read-only: you connect, reconnect and disconnect them in **Settings → Plugs**, and the Vault's own add, edit and delete refuse them.

Only the plug that connected one uses it. It never shows in a bot's `vault_list`, `secret_get` and `secret_request` refuse it, and it isn't offered as a header secret. MiPi sends its access token as `Authorization: Bearer`, renews it with the refresh token (one renewal at a time), and hides every token it holds, old and new, from anything the service sends back. A plug tool set to **Allow** runs without a card; **Ask first** asks, as for any plug.

While you sign in, MiPi keeps the half-finished sign-in (its PKCE verifier and client details) for ten minutes, encrypted and bound to that sign-in's `state`. It is never backed up, it can be used once, and chats and reminders running meanwhile leave it alone.

## Check how an item was used

Each card shows its latest use, or **Never used**. Choose **View audit** to see the calling bot, tool, HTTP method,
destination, decision and status or reason. The audit lists newest entries first and omits URL query strings.

## Move your old personal items

Open **Settings → Vault** and look for **Move your old personal items**. Use the old passphrase or recovery key.
The browser opens the items locally and closes them when you leave or after 15 minutes of inactivity.

- Choose **Move logins** to save eligible logins for MiPi with **Ask on first use**. Each successful move replaces the
  old personal row with the encrypted Settings → Vault login. If a login can't move, the old item stays available.
- Choose **Download** for the remaining readable items, including cards, contacts and notes. Download first if a
  login's hint is too long for Settings → Vault. The JSON file is **unencrypted**. Confirm you saved it somewhere safe
  before deleting old items, then delete the unencrypted copy when you no longer need it.
- Choose **Delete the rest** once you have the download. If the remaining items are unreadable, you can explicitly
  confirm deleting them. Unreadable items are excluded from the download and require separate confirmation even if you
  downloaded other items. If only the old keys remain, choose **Remove old passphrase keys**.

If Settings → Vault is locked, you can still download and delete old items. The move box disappears once the old
items and keys are gone.
