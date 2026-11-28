# Using the Vault

Open **Vault** from the web app's Spaces menu or phone tabs. Use this space for bot secrets such as API keys and tokens. Enter their values here and keep them out of chat, Telegram and hints. MiPi encrypts the value and shows only the metadata after saving.

## Set up the lane key

1. In **Vault**, choose **Make a lane key**, then **Copy**. The browser generates the key in the tab.
2. In the MiPi GitHub repository, go to **Settings → Environments → staging → Add environment secret**. Name it `MIPI_VAULT_KEY` and paste the key.
3. Dismiss the key in Vault. For production, generate a fresh key and add it to the **production** environment.
4. After the lane deploys with the key, reopen Vault. Keep a secure copy of each lane key so you can restore its backups.

If Vault is locked, its banner shows the reason. You can still edit metadata or revoke access, inspect the audit and delete bot secrets. Adding a secret or replacing its value requires an open vault. Follow the deployment guide when changing the lane key for an existing vault. [Vault key rotation](deployment.md#the-vault-key).

## Add or change a bot secret

1. Choose **Add secret**. Pick a service preset for GitHub, Linear or Cloudflare, or use **Generic** and set the type and allowed hosts yourself.
2. Give the secret a name and enter its value. MiPi values must have at least eight characters. **Bearer token** uses the Authorization header with the Bearer prefix. **API key header** sends the value in the header you name.
3. Choose **No bot access**, **Ask for approval** or **Allow eligible reads**, and select the bots that may use the secret. Archived grants stay visible so you can revoke them. An empty list grants access to no bots.
4. Open **Advanced** to allow other HTTP methods, limit requests by path, set a port, add a hint or set an expiry. By default, the policy allows GET on port 443. A path prefix such as `/projects` matches complete path segments. **Custom header** opens Advanced so you can enter a header name and a template with one `{}` placeholder.

Use **Edit → Replace value** to rotate a stored token. The input opens blank. The secret keeps its ID and audit trail. **Delete** removes the secret and keeps its audit on the server.

## Use a bot secret

MiPi can attach an API key or token to an HTTPS request within the policy you set. A bot's side chats inherit its grants. The assistant can list the names, categories and hosts of the active secrets granted to its bot.

Open MiPi on the web to answer an approval request. The card shows the secret's name, the HTTP method and the destination host and path.

- **Ask for approval** asks every time.
- **Allow eligible reads** allows GET and HEAD during a direct owner turn that has used no untrusted tools. A read also asks if the turn came from a reminder, the relay or another bot, or if MiPi used an untrusted tool such as Web pages.
- POST, PUT, PATCH and DELETE always ask. If you deny the request or leave it unanswered for 24 hours, MiPi skips it.

MiPi checks the current policy again after approval.

## Check how a secret was used

Each card shows its latest audit time, or **Never used**. Choose **View audit** to see the calling bot, tool, HTTP method, destination, decision and status or reason. The audit lists newest entries first and omits URL query strings.

Personal vault items are planned separately.
