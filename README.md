# MiPi

MiPi is a personal assistant that is always on and belongs to one person. You talk to it from a web page or from Telegram, and it remembers your conversations, keeps track of what matters to you, and reminds you when you ask.

MiPi runs in your own Cloudflare account. To answer you, it sends your messages and relevant conversation context to your model provider.

> MiPi is in early alpha. It is used every day by its owner, but expect rough edges and changes between releases.

## Our principles

**Your software. Your infrastructure. Your identity. Your data.**

If the original developers walked away tomorrow, you should still be able to run MiPi, maintain it and take your data with you. That is the test we use when deciding what to build.

- **You control your identity.** You should never need an account with the MiPi project or have to give its developers your name or email address.
- **Privacy comes first.** No hidden telemetry. Running MiPi should give its developers no access to your conversations, credentials or installation.
- **You choose what to connect.** Optional services stay off until you enable them. Before you connect one, you should know what it can read or change.
- **You can take MiPi with you.** We design for portable data and settings. You can [back up and restore your assistant](docs/deployment.md), inspect the source, and [modify and share your own version](LICENSE).

## What MiPi can do

- **Pick up where you left off.** The web app always opens your conversation, on any device, so you can start on your phone and carry on at your desk.
- **Remind you and do things later.** Ask for a reminder or a repeating task in plain words, such as "remind me to call the dentist tomorrow at 9" or "every Monday, ask me for my weekly goals". Times use your own time zone.
- **Remember what you tell it to.** Ask it to keep a preference or a fact about you, and it carries that into every later conversation. If it read a web page in that turn, it asks you to approve first, on the web, so a page can't put words in your memory.
- **Let a bot bring in help.** MiPi or one of your purpose bots can start cobots, workers of its own with their own purpose, and hand them work. They show under their bot, and you can archive them at any time. Your own side chats stay separate and never use the Vault.
- **Search the web.** With a free search key set (Exa, Tavily, TinyFish, or your own SearXNG), MiPi looks up current facts and official addresses, and moves to another search service when one runs out. [Web search](docs/web-search.md).
- **Alert your devices.** With Web Push set up, a reminder, an approval waiting for you or a cap being reached shows as a notification on your phone or computer while MiPi isn't open, naming only the bot, never what it said. [Notifications](docs/web-push.md).
- **Look back.** Ask what you decided about something last month, and it searches your past conversations for the answer.
- **Use bot secrets on approved sites.** Grant a bot access to an API key or token in Settings → Vault so it can make requests within the rules you set. Requests that change data ask you first, unless they are a plug tool you set to Allow. [Using bot secrets](docs/vault.md).
- **Connect remote services.** Add a service's MCP address in Settings → Plugs, such as Plane, and choose which bots may use it. A plug can sign in with a Vault secret, and you set each of its tools to Allow, Ask first or Block, as with connectors in Claude. Calls that only read don't ask. [Plugs](docs/plugs.md).

MiPi only does what it has been given tools for. It can't reach your files or run programs on your computer unless you set that up:

- **A cloud sandbox** (planned) will let bots you choose run commands and keep files in an isolated container in your own Cloudflare account, never on your computer. It will need the Workers Paid plan.
- **Your own computers** (Linux and Windows) can be reached if you install a small helper on them and pair it with MiPi. This is optional, and off for every bot until you turn it on. The helper connects out to MiPi, so nothing on your computer is opened to the internet. Its file tools only work in the project folders you choose. It can read there for bots you allow; before it writes or runs anything, it asks you, and your yes lasts 15 minutes or an hour in that one conversation. Reminders and other assistants can never use it. A command it runs has your full permissions on that computer, so only allow bots and folders you trust.

If you used the old passphrase vault, move or download those items from [Settings → Vault](docs/vault.md#move-your-old-personal-items).

## Ways to talk to MiPi

| Way in       | What it is                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------- |
| **Web app**  | The main chat page. You sign in with your email, and it opens straight back into your conversation.           |
| **Telegram** | A private bot that answers only you. Press **Start**, then just write.                                        |
| **Relay**    | A private connection that lets another assistant of yours, such as PiDu, send MiPi a message and get a reply. |

All three lead to the same assistant, with the same memory and reminders.

### Telegram commands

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

## Your data and privacy

- **Logins and secrets stay in the Vault.** Add them in Settings → Vault, choose which bots may use each one and when, and see each item's audit history. [Using the Vault](docs/vault.md).
- **Only you can use it.** The web app is behind a sign-in, and the Telegram bot answers only the accounts you allow. Messages from anyone else, or from a group, get no reply.
- **Backed up before every update.** Each update first saves a copy of your assistant's data. If a backup cannot be made, the update stops.
- **A daily spending limit.** Work you didn't ask for at that moment, such as reminders and background memory, stops for the day once MiPi's own estimate of what it spent reaches the limit you set in Settings → Usage. Your own messages still go through. You can also pause MiPi completely.
- **Safe when something goes wrong.** If MiPi finds data it does not understand, it stops and says so instead of carrying on and risking damage. Updates can be rolled back, and a backup can be restored.
- **Your own account.** MiPi runs on Cloudflare, and its answers come from the model provider OpenCode Go, so your messages go to that provider.

## Getting set up

MiPi is built to be run by one person for themselves. Setting it up takes a Cloudflare account, a GitHub account and a few minutes in each, and these guides walk through it:

1. [Deployment and operations](docs/deployment.md): where MiPi runs, how updates work, and how to back up, restore and roll back.
2. [Cloudflare Access](docs/cloudflare-access.md): put the sign-in in front of MiPi.
3. [Telegram](docs/telegram.md): create your private bot.
4. [The PiDu relay](docs/relay.md): connect another assistant (optional).
5. [Your computers](docs/computers.md): pair your own Linux or Windows PC from Settings → Computers (optional).

## For developers

Working on the code is covered in [Development](docs/development.md). Coding agents follow [`AGENTS.md`](AGENTS.md). MiPi is built on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable), which is experimental, and every place MiPi works around it is recorded in the [Pi Durable ledger](docs/pi-durable-ledger.md). The history of changes is in [`CHANGELOG.md`](CHANGELOG.md).

## Licence

MiPi is released under the [MIT License](LICENSE).

**Fixture databases (from `0.1.0-beta.1`).** From beta on, data a release stored must open on every later build. `test/fixtures/db/` holds one export per release that changed stored data, and `test/fixtures.test.ts` restores each into a fresh agent through the admin API on every `pnpm test`, checking that it opens and that its lessons, relay answers, channel bindings and repeating reminder still work. After `pnpm bump` for such a release, run `pnpm fixture:capture`: it seeds an agent with every kind of data the build writes (`test/fixture-capture.test.ts`), writes `test/fixtures/db/<version>.json`, and refuses to overwrite one that exists. Commit the file with the release.

## Credits

Seeded from [`earendil-works/pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare) @ `b68bf92` (MIT, `LICENSES/pi-durable-cloudflare.txt`). Some code is adapted from [`TannerMidd/pi-pocket`](https://github.com/TannerMidd/pi-pocket) @ `2f060f2` (MIT, `LICENSES/pi-pocket.txt`); those files say so in their first line.

Plans follow two todo tools: the repair of a list sent as text is adapted from [`@juicesharp/rpiv-todo`](https://www.npmjs.com/package/@juicesharp/rpiv-todo/v/2.16.0) 2.16.0 (MIT, `LICENSES/rpiv-todo.txt`), and the whole-list design, its statuses and its count line from [`anomalyco/opencode`](https://github.com/anomalyco/opencode) @ `371df75` (MIT, `LICENSES/opencode.txt`).

Part of the development bench (`bench/verdict.ts`) is adapted from Roam in [`earendil-works/pi`](https://github.com/earendil-works/pi) @ `6549fef` (MIT, `LICENSES/pi.txt`).

The "MiPi" lettering in the logo is outlined from [Onest](https://github.com/googlefonts/onest) (SIL Open Font License 1.1). No font file is included.
