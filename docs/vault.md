# Using the Vault

Open **Vault** from the web app's Spaces menu or phone tabs. Use this space for bot secrets such as API keys and tokens. Enter their values here and keep them out of chat, Telegram and hints. MiPi encrypts the value and shows only the metadata after saving.

## Set up the lane key

1. In **Vault**, choose **Make a lane key**, then **Copy**. The browser generates the key in the tab.
2. In the MiPi GitHub repository, go to **Settings → Environments → staging → Add environment secret**. Name it `MIPI_VAULT_KEY` and paste the key.
3. Dismiss the key in Vault. For production, generate a fresh key and add it to the **production** environment.
4. After the lane deploys with the key, reopen Vault. Keep a secure copy of each lane key so you can restore its backups.

If Vault is locked, its banner shows the reason. You can still edit metadata or revoke access, inspect the audit and delete bot secrets. Adding a secret or replacing its value requires an open vault. Follow the deployment guide when changing the lane key for an existing vault. [Vault key rotation](deployment.md#the-vault-key).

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

## Add or change a bot secret

1. Choose **Add secret**. Pick a service preset for GitHub, Linear or Cloudflare, or use **Generic** and set the type and allowed hosts yourself.
2. Give the secret a name and enter its value. MiPi values must have at least eight characters (a site login's password can be shorter). **Bearer token** uses the Authorization header with the Bearer prefix. **API key header** sends the value in the header you name.
3. Choose **No bot access**, **Ask for approval** or **Allow eligible reads**, and select the bots that may use the secret. A new secret starts at **Ask for approval** with the main bot (MiPi) selected, so it works on first use and asks you each time. Archived grants stay visible so you can revoke them. An empty list grants access to no bots.
4. Open **Advanced** to allow other HTTP methods, limit requests by path, set a port, add a hint or set an expiry. By default, the policy allows GET on port 443. A path prefix such as `/projects` matches complete path segments. **Custom header** opens Advanced so you can enter a header name and a template with one `{}` placeholder.

Use **Edit → Replace value** to rotate a stored token. The input opens blank. The secret keeps its ID and audit trail. **Delete** removes the secret and keeps its audit on the server.

### Change a secret's type

A secret can switch between a header type (**Bearer token**, **API key header**, **Custom header**) and **Site login**,
but only when you give it a new value at the same time. Choose **Edit**, tick **Replace value**, pick the new **Type**,
and enter the new value: a password for a site login, or a token for a header type. The secret keeps its ID, its bot
grants and its audit history, so you don't need to grant the bots again.

The new value follows the new type's rules: a site login's password can be short, and a header value needs at least
8 characters. Turning a site login into a header secret ends its session. Without **Replace value**, the type stays
the same kind, so a stored password is never sent as a header and a stored token is never typed into a login form. If
you untick **Replace value** after switching kinds, the form goes back to the saved type.

## Keep a bot secret in Bitwarden

When the lane has a Bitwarden token ([setup](deployment.md#bitwarden-optional)), **Add secret** shows a **Provider**
choice. Pick **Bitwarden** and enter the secret's UUID as the **Provider reference** (in Bitwarden, the secret's **⋮ →
Copy secret UUID**). The machine account must be able to read the project that holds it.

MiPi stores only the UUID. Each time a bot uses the secret, after the policy and any approval, MiPi reads the value
from Bitwarden for that one request, then forgets it. Rotate the value in Bitwarden; nothing changes in MiPi. If
Bitwarden can't answer, the request refuses with the reason (for example, the secret is missing or the token was
revoked) and never falls back to anything else.

## Keep a site login in Bitwarden Password Manager

This is optional. For a plain username and password you don't need Bitwarden: see [Add a site login](#add-a-site-login).

Once **Bitwarden logins** is turned on in **Settings → Vault** and connected in the Vault
([setup](deployment.md#bitwarden-password-manager-logins-optional)), a site login can take both its username and its
password from a login in Bitwarden **Password Manager** (MIPI-112). In **Add secret**, set **Type** to **Site login**,
pick **Bitwarden logins** as the **Provider**, and choose the login from the **Login** list (MIPI-114). The list shows
each login the MiPi Bitwarden account can see by its name and username, never a password. Picking one fills in the
name and the site when they are empty. There is no ID to copy.

To move an existing secret over, press **Edit** on its card. **Type** lists every type: choosing **Site login** for a
header secret ticks **Replace value**, since the other kind needs a new value (MIPI-110).

You don't need to type the username. The **Account label** is optional: when you have several accounts on one site,
give each a label (or a name such as "Reddit (alice)") so the assistant can ask which one to use and the approval card
names it. MiPi doesn't look anything up in Bitwarden to show it.

Each time MiPi signs in, it reads the item's username and password from Bitwarden, then forgets them. Change either in
Bitwarden and the next sign-in uses the new one. If Bitwarden can't answer, or the item isn't a login, is in the trash
or has no username or password, the sign-in refuses with that reason.

MiPi signs in only to a site the item is for: one of the item's **Website** entries must be the site login's host, or a
parent of it (an item for `reddit.com` also covers `www.reddit.com` and `old.reddit.com`, unless its match detection
is set to **Host**, **Exact** or **Starts with**, which count that host alone). An item for a sibling subdomain alone doesn't count either: one saved with only `old.reddit.com` isn't for
`www.reddit.com`. Bitwarden itself would match it, using a list of public suffixes MiPi doesn't carry, and guessing
without that list could match a whole country domain such as `co.uk`. Add the site's own address, or the bare domain,
to the item's **Website** entries. Entries set to **Regular expression**
or **Never** don't count. Otherwise the sign-in refuses and says which address to add, so a wrong item reference never
sends one site's password to another. An item with **Master password re-prompt** on refuses too, since MiPi can't
answer that prompt. **Bitwarden logins** holds site logins only, so
it isn't offered for API keys and tokens.

## Add a site login

A site login lets a bot use a website you sign in to, without you copying cookies out of a browser. Choose **Add
secret**, set **Type** to **Site login**, and enter the site (exactly one host name, such as `forum.example.com`),
the username and the password. A new secret starts as **Ask for approval** for MiPi, so it works right away; change **Bot access** and **Granted bots** to widen or narrow that. The password can also live in Bitwarden: pick it as the **Provider**, as for any bot secret.

A site login's password can be any length the site allows (MIPI-109). Every other bot secret must be at least 8
characters. A password shorter than 8 characters is easier to guess, and the form warns you about it. MiPi hides a
short password in responses only where it stands alone: not where it is part of a longer word.

When a bot uses the site, MiPi signs in itself through the site's login form, keeps the session in memory, and sends
it with the bot's requests. If the site signs MiPi out (a redirect to the login page, a 401, or a 403 on a read), MiPi
signs in again once and retries. A change the site answers with 403 is shown to the bot as it is, and never sent twice. After a restart it signs in again on first use. Neither the bot nor you ever see the password
or a session cookie: responses are scrubbed of both. Access, approvals and the audit work as for any bot secret. Editing or
deleting a site login ends its session. To turn a header secret into a site login (or back), see
[Change a secret's type](#change-a-secrets-type).

By default MiPi loads `https://<site>/login`, posts the form back to the same address with the fields `username` and
`password`, and counts the sign-in as working when the site answers without an error and sets a cookie. Open
**Advanced** when a site differs:

- **Login page** and **Form address**: where the form is, and where it is posted.
- **Username field** and **Password field**: the form's field names.
- **CSRF token from**: a hidden input on the login page, or a cookie, and whether it goes back as a form field or a
  header.
- **Session cookie**: the cookie the site sets once you're signed in. Naming it makes the check exact.

Some sites can't be signed in to this way. When the login asks for a CAPTCHA, a second factor (2FA) or a bot check,
MiPi refuses with that reason instead of trying to get past it. Those sites need the browser route (Vault 9).

## Use a bot secret

MiPi can attach an API key or token to an HTTPS request within the policy you set. A bot's side chats inherit its grants. The assistant can list the names, categories and hosts of the active secrets granted to its bot. For a site login it also sees the username, never the password, so it can tell several accounts on one site apart.

If more than one site login could be for the site, and you didn't say which account, the assistant asks you which one
to use before it signs in. For example, with two Reddit logins, "Sign in to Reddit" gets a question naming both
accounts. Name the account in your message to skip the question. The username isn't treated as a secret: MiPi doesn't
hide it in page text, where a handle or an email address is ordinary content.

Open MiPi on the web to answer an approval request. The card shows the secret's name, the HTTP method and the destination host and path. For a site login, the card also shows the account's username, for example **Use Reddit (alice) for GET www.reddit.com/…**, so you can catch the wrong account before anything runs.

- **Ask for approval** asks every time.
- **Allow eligible reads** allows GET and HEAD during a direct owner turn that has used no untrusted tools. A read also asks if the turn came from a reminder, the relay or another bot, or if MiPi used an untrusted tool such as Web pages.
- POST, PUT, PATCH and DELETE always ask. If you deny the request or leave it unanswered for 24 hours, MiPi skips it.

MiPi checks the current policy again after approval.

## When a bot needs a secret

A bot can ask for a missing API key or token. Open the request in Chat or Workbench and enter the
value in the masked field. Review the requesting bot, host, methods and header before saving.
Telegram points you to MiPi on the web. Always enter the value in the Vault card.

- **Save & continue** stores the secret and gives the waiting bot its Vault ID. Access asks for
  approval by default. You can allow eligible reads automatically if you select only GET or HEAD.
- **Save locked** stores the secret with no bot access and ends the request. Configure access in
  Vault when you're ready to use it.
- **Deny** ends the request without saving a secret.

## Check how a secret was used

Each card shows its latest audit time, or **Never used**. Choose **View audit** to see the calling bot, tool, HTTP method, destination, decision and status or reason. The audit lists newest entries first and omits URL query strings.

## Keep personal items

Open **Vault → Personal** for logins, payment cards, contacts and notes. Choose a passphrase of at least 12 characters and confirm it.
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
