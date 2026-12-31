<p align="center">
  <img src="public/icons/mipi-dip-192.png" width="76" alt="">
</p>

<h1 align="center">MiPi</h1>

<p align="center">
  <strong>A personal AI assistant you run in your own Cloudflare account.</strong><br>
  Give each project a bot of its own. Pick up the conversation on your phone.
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#our-principles">Our principles</a> ·
  <a href="#guides">Guides</a> ·
  <a href="CHANGELOG.md">What's new</a>
</p>

![Trail Guide plans a Saturday walk on desktop and helps pack for it on mobile.](docs/images/mipi.png)

<p align="center">
  <a href="docs/images/desktop.png">Desktop</a> ·
  <a href="docs/images/mobile.png">Mobile</a> ·
  <em>Sample conversations with fictional bots</em>
</p>

## One assistant, a bot for each job

Give **Trail Guide** your favorite walks, keep recipes with **Kitchen Table**, and let **Book Club** remember where you left off. Each bot has its own conversation and memory. MiPi keeps running when you close the app.

- **“What did we decide last time?”** Search past conversations or ask a bot to remember a preference for next time.
- **“Remind me Friday evening.”** Set a one-time reminder or a recurring check-in in your time zone. Get a [notification](docs/web-push.md) when it’s time.
- **“Find a shorter trail near the lake.”** Turn on [web search](docs/web-search.md) or connect a service through [Plugs](docs/plugs.md). You decide which bots can use it.

Use the web app on desktop or mobile, message your bot on [Telegram](docs/telegram.md), or connect another assistant through the [relay](docs/relay.md). They all reach the same MiPi.

## Get started

**Early alpha.** Setup currently takes a Cloudflare account, a GitHub account and an OpenCode Go API key. The core assistant can run on Cloudflare’s free plan. Model usage is separate.

1. **Host MiPi.** Follow the [deployment guide](docs/deployment.md) to configure your Worker, model provider and backups.
2. **Protect your sign-in.** Follow the [Cloudflare Access guide](docs/cloudflare-access.md) to restrict access to your account.
3. **Start a conversation.** Open your Worker’s address and ask MiPi to remember something useful. Create a purpose bot when you want a separate conversation and memory for a project.

## Our principles

**Your software. Your infrastructure. Your identity. Your data.**

If the original developers walked away tomorrow, you should still be able to run MiPi, maintain it and take your data with you.

- **Your identity belongs to you.** You should never need a central MiPi account or have to give the project’s developers your name or email address.
- **Privacy by default.** No hidden telemetry. Running MiPi should give its developers no access to your installation, credentials or conversations.
- **Connections are your choice.** You decide which services to enable, what each bot can use and when it must ask first.
- **You can take MiPi with you.** We design for portable data and settings. You can [back up and restore your assistant](docs/deployment.md), read the source, and [modify and share your own version](LICENSE).

**Where your messages go.** MiPi stores your conversations in your Cloudflare account. To answer you, it sends messages and relevant context to your model provider. Services you connect also receive the data needed for the requests you make through them.

## Guides

| I want to…                            | Start here                                                                                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| Talk to MiPi from another app         | [Telegram](docs/telegram.md) · [Relay](docs/relay.md)                                         |
| Get alerts on my phone                | [Web Push](docs/web-push.md)                                                                  |
| Connect a service or search the web   | [Plugs and MCP](docs/plugs.md) · [Web search](docs/web-search.md)                             |
| Control how bots use credentials      | [Vault](docs/vault.md) · [Move older Vault items](docs/vault.md#move-your-old-personal-items) |
| Give a bot access to a project folder | [Pair a Windows or Linux computer](docs/computers.md)                                         |
| Update, back up or restore MiPi       | [Deployment and operations](docs/deployment.md)                                               |

<details>
<summary><strong>How do I control access and spending?</strong></summary>

Use **Settings → Vault** to choose which bots can use a credential and review its history. Side chats never use the Vault. In **Settings → Plugs**, choose Allow, Ask first or Block for each tool. A bot can also delegate part of a task to a helper that appears under it in the sidebar.

In **Settings → Usage**, set a daily limit for background work. When MiPi estimates that it has reached the limit, reminders and other background tasks pause for the day. You can still send messages.

</details>

<details>
<summary><strong>What can a bot do on my computer?</strong></summary>

Computer access starts off. You pair the computer, choose project folders and enable access for each bot. File tools stay within those folders. Writing files or running commands requires your approval for 15 minutes or an hour in that conversation. **Commands run with your full account permissions** and can reach beyond the selected folders.

</details>

<details>
<summary><strong>Telegram commands</strong></summary>

| Command       | What it does                                         |
| ------------- | ---------------------------------------------------- |
| `/help`       | Show the available commands                          |
| `/bot`        | List your bots                                       |
| `/bot <name>` | Talk to that bot in this chat, until you switch back |
| `/new [name]` | Start a side chat of your own, under no bot          |
| `/model`      | Show or change the model this chat's bot uses        |
| `/profile`    | Show or change which tools this chat's bot may use   |
| `/usage`      | Point to Settings → Usage in the web app             |
| `/version`    | Show which version of MiPi is running                |

</details>

## For developers

[Development](docs/development.md) · [Architecture](docs/architecture.md) · [Agent instructions](AGENTS.md) · [Pi Durable ledger](docs/pi-durable-ledger.md)

MiPi builds on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable). The ledger tracks where MiPi depends on experimental behavior and what to review when upgrading.

<details>
<summary><strong>Database compatibility for contributors</strong></summary>

From beta on, data a release stored must open on every later build. `test/fixtures/db/` holds one export per release that changed stored data, and `test/fixtures.test.ts` restores each into a fresh agent through the admin API on every `pnpm test`, checking that it opens and that its lessons, relay answers, channel bindings and repeating reminder still work. After `pnpm bump` for such a release, run `pnpm fixture:capture`: it seeds an agent with every kind of data the build writes (`test/fixture-capture.test.ts`), writes `test/fixtures/db/<version>.json`, and refuses to overwrite one that exists. Commit the file with the release.

</details>

## License and credits

MiPi is available under the [MIT License](LICENSE).

<details>
<summary><strong>Upstream projects and artwork</strong></summary>

Seeded from [`earendil-works/pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare) @ `b68bf92` (MIT, `LICENSES/pi-durable-cloudflare.txt`). Some code is adapted from [`TannerMidd/pi-pocket`](https://github.com/TannerMidd/pi-pocket) @ `2f060f2` (MIT, `LICENSES/pi-pocket.txt`); those files say so in their first line.

Plans follow two todo tools: the repair of a list sent as text is adapted from [`@juicesharp/rpiv-todo`](https://www.npmjs.com/package/@juicesharp/rpiv-todo/v/2.16.0) 2.16.0 (MIT, `LICENSES/rpiv-todo.txt`), and the whole-list design, its statuses and its count line from [`anomalyco/opencode`](https://github.com/anomalyco/opencode) @ `371df75` (MIT, `LICENSES/opencode.txt`).

Part of the development bench (`bench/verdict.ts`) is adapted from Roam in [`earendil-works/pi`](https://github.com/earendil-works/pi) @ `6549fef` (MIT, `LICENSES/pi.txt`).

The "MiPi" lettering in the logo is outlined from [Onest](https://github.com/googlefonts/onest) (SIL Open Font License 1.1). No font file is included.

</details>
