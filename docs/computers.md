# Your computers

MiPi can reach your own Linux and Windows PCs (MIPI-153). Each PC runs Pi Durable's small helper, `pi-env agent`, which connects out to MiPi over `wss` and keeps that connection open; nothing on the PC is opened to the internet, and MiPi never connects in. While the PC is asleep, off or offline, MiPi says so.

You turn computers on, pair a PC, choose its folders, check, revoke and remove it in Settings → Computers, or from the command line. Each bot has its own switch there, off for every bot, MiPi included; a bot's cobots follow it. A bot with its switch on can read inside the folders you allow, and can change files and run commands there once you say yes on a card, for 15 minutes or an hour (below, "What bots can do"). MiPi or a purpose bot can also ask you to allow another folder.

What MiPi will and won't do there is in [`AGENTS.md`](../AGENTS.md) ("The owner's own computers"): only folders you set, never the home folder; a command runs with your full permissions on that PC, and what it sends over the network leaves from the PC, where MiPi can't see it.

Each command below is given for a Linux or macOS shell and for Windows PowerShell. In PowerShell, environment variables are `$env:NAME`, and `curl` must be written `curl.exe` (plain `curl` is PowerShell's own `Invoke-WebRequest`, which takes other options).

## 1. No key to add

Computers need no secret of their own. The relay signs the PCs' access tokens with a key derived from the lane's `MIPI_VAULT_KEY` (HKDF-SHA256), which every lane already has. Without `MIPI_VAULT_KEY` the relay doesn't exist on that lane: every `/v1` path answers `404`.

Rotating `MIPI_VAULT_KEY` (with `MIPI_VAULT_KEY_PREVIOUS`, `docs/vault.md`) changes the signing key too. The PCs' tokens are refused once and they get new ones with their refresh tokens, which are not signed: no PC needs pairing again.

Lanes that set the retired `MIPI_PC_TOKEN_KEY` can delete it from the lane's GitHub Environment (Settings → Environments → the lane → Environment secrets): nothing reads it any more.

## 2. Cloudflare: let the relay past Access

Use three **standalone** Self-hosted applications per Access-enabled lane, like the relay's (`docs/relay.md`). In Zero Trust → Access controls → Applications, select the lane's hostname and set each path policy to **Action: Bypass**, **Include: Everyone**. On an existing lane, widen `v1/oauth/token` to `v1/oauth` and add `v1/pair`.

| Application name        | Path         | Covers                                                 |
| ----------------------- | ------------ | ------------------------------------------------------ |
| `mipi-staging-pc-token` | `v1/oauth`   | device requests, token exchange and token refresh      |
| `mipi-staging-pc-relay` | `v1/servers` | each PC's connection and its sessions (`v1/servers/…`) |
| `mipi-staging-pc-pair`  | `v1/pair`    | Linux and Windows installation scripts                 |

No leading slash or `*`. Settings and its approval endpoint keep the owner's sign-in. The Worker checks computer access tokens and answers `404` to unrecognized `/v1` paths. After staging deploys, check signed out that both install URLs return `200`, and that an unknown path inside `/v1/pair` returns `404`.

## 3. Turn computers on

Settings → Computers → **Computers**. It is off on every lane, existing ones included, until you turn it on. Turning it off pauses computers at once: each PC's connection closes, and it is refused (`409`) until you turn it back on. Your pairings stay, so the PCs reconnect by themselves.

While computers are off, each PC's helper keeps trying, up to every 30 seconds, and each try wakes MiPi just to be refused: about 2,880 wake-ups a day per PC. That is well within the Workers free plan for a few PCs. To stop it, stop the helper on the PC (or remove the PC).

### Turning it on for production

Production starts with computers off and nothing paired: PCs, folders and bot switches are each lane's own. Once the version you want is deployed there:

1. Add the three Bypass applications for production's hostname, with the paths `v1/oauth`, `v1/servers` and `v1/pair` (section 2).
2. Signed out, open `https://<production>/v1/pair/install.sh` and `/v1/pair/install.ps1`: each answers `200`. `/v1/servers` answers `404`, and `/api/unlock` is still refused by Access.
3. Turn on Settings → Computers, pair each PC with production's own command, and set its folders. A PC's pi-env connects to one lane: production's command moves a PC there from staging, where it then shows as offline until you remove it.
4. Turn on the switch of each bot that needs it, then go through "Verify (per lane)" below.

## 4. Pair a PC

**On Linux** you need `curl`, `tar` and systemd. **On Windows**, install [Git for Windows](https://git-scm.com/download/win) first: `bash` and **Check** run in its Git Bash, and without it only `powershell` runs commands there. Use a normal PowerShell window, not an administrator one.

In Settings → Computers → **Installation commands**, copy the command for the computer you want to pair. For example, replace the address below with your lane.

```sh
curl -fsSL 'https://mipi-staging.example.com/v1/pair/install.sh' | sh
```

```powershell
Invoke-Expression (Invoke-RestMethod 'https://mipi-staging.example.com/v1/pair/install.ps1')
```

The installers use `curl` and `tar` to download and unpack the official pi-env 1.12.0 archive after verifying its SHA-512 checksum. Linux and Windows installations support x64 and arm64 and need no Node or npm. On Windows a console window opens for a moment during the installation and closes by itself.

When pi-env shows the short code, open its Settings link or enter the code under **Pair a computer** on any signed-in device. Choose **Review code**, name the computer if you like, then approve it. The code expires in five minutes. After the installer finishes, refresh Settings to see the computer, then press **Check**: it says "Works" once a command ran there. On the PC, `pi-env status` shows `relay: connected`.

### Update or repair pi-env

**Check** also compares the PC's pi-env with the version MiPi is built for, and says so when they differ ("pi-env … differs from expected …"); `pnpm computers check` prints the same warning. Run the same one-liner again to update the installation, or to start pi-env again if it stopped. It keeps an installed pi-env of the same or a newer version. If pi-env runs on Linux but misbehaves, restart it with `systemctl --user restart pi-env`: the one-liner leaves a running one alone. On Windows it stops the installed pi-env first and waits for it to exit, and starts it again if the installation fails.

### Bring back a revoked PC

Running the plain one-liner on a revoked PC doesn't bring it back, though it reports success: pi-env keeps its old login. Instead, choose **Pair again with a recovery code** on that PC in Settings → Computers, and run the command it shows on the PC within 15 minutes. It is the same install script with a one-time code for that PC, which keeps its id, name and folders. On Windows it stops and restarts pi-env like any reinstall.

### Pair a PC you removed

A removed PC still has its old login, so the one-liner doesn't bring it back either. Delete `credentials.json` in pi-env's data folder (Linux: `~/.local/share/pi/env`, Windows: `%LOCALAPPDATA%\Pi\env`; `pi-env paths` prints it), then run the one-liner. It joins as a new computer, without its old folders.

### From the command line

To pair without Settings, set the lane's deploy credentials in the environment (`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`, or `ADMIN_TOKEN` on a lane without Access). Set `MIPI_URL` to the lane's address. An explicit `--url` takes precedence.

```sh
export MIPI_URL=https://mipi-staging.<you>.workers.dev
export CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=…
pnpm computers on
pnpm computers pair --name "Desk PC"
```

```powershell
$env:MIPI_URL = "https://mipi-staging.<you>.workers.dev"
$env:CF_ACCESS_CLIENT_ID = "…"; $env:CF_ACCESS_CLIENT_SECRET = "…"
pnpm computers on
pnpm computers pair --name "Desk PC"
```

These last for that terminal window only; set them again in a new one.

`pair` prints a one-time code (15 minutes) and the command to run on the PC for each system; with `--computer <id>` the code is for that PC and brings it back. The code goes to the install script in a variable (`MIPI_CODE`, or `$MipiCode` in PowerShell), which hands it to pi-env on stdin, never in a process's arguments.

On Linux pi-env installs a systemd user service that starts at login, and turns on lingering so it runs without a session. On Windows it installs a scheduled task at logon. Upstream marks the Windows task unvalidated; on MiPi's staging test it connected and came back after a reboot. pi-env's own task opens a console window that disconnects the PC when it is closed, so the installer has the task start pi-env through a small script, `launch.js` in pi-env's data folder, which runs it with no window. Stopping the task stops pi-env within a few seconds. A PC paired before this change gets it the next time you run the install command.

`pi-env status` on the PC shows `relay: connected` once it is in, and the PC's `serverId`: the ID Settings shows. The installed program is `bin/pi-env` (`bin\pi-env.exe`) in pi-env's data folder.

## 5. Folders, check, revoke, remove

Settings → Computers does each of these for a PC. **Choose a folder…** walks the PC's folders from its home folder, one level at a time, while it is online; you can also type a path, online or not. Each PC shows a short ID, and a warning when two have the same name: compare it with `serverId` before you remove one.

From the command line, with `MIPI_URL` set (above); the commands are the same in PowerShell, with a Windows folder in double quotes:

```sh
pnpm computers on | off                    # the master switch; off pauses every PC and keeps the pairings
pnpm computers list                        # the switch, then each PC: id, name, roots, paired, online; idle pings (below)
pnpm computers check  --computer <id>      # hello (version, os, home) and `echo mipi-check`
pnpm computers folders --computer <id> [<folder>]   # folder names in a folder (default: home), to pick roots from
pnpm computers roots  --computer <id> /home/me/src/MiPi "C:\Users\me\src\MiPi"
pnpm computers revoke --computer <id>      # its connection drops and its tokens stop at once
pnpm computers remove --computer <id>      # revoked and forgotten
pnpm computers audit  [--computer <id>] [--limit <n>] [--before <row id>]   # what happened, newest first (section 7)
```

**Uninstalling pi-env on the PC** (`pi-env uninstall`, there) is separate from removing it here. From pi-env 1.11.0 it signs the PC out of MiPi first, also while Computers is off, so the PC then shows as revoked with its name and folders kept; choose **Remove** to forget it. An installation that still has pi-env 1.10.0 only removes itself: the PC shows as offline until you revoke or remove it. If MiPi can't be reached, 1.11.0 removes nothing and says so; `pi-env uninstall --force` goes on anyway, and you then revoke or remove the PC here.

A wrong or missing option prints the problem and the usage line and exits with code 2; missing credentials print one line and exit with code 1.

A revoked PC reports `revoked` in `pi-env status` and tries again every 5 minutes. To bring it back, pair it again with `pnpm computers pair --computer <id>`: a code bound to that PC, which keeps its id, name and roots. Roots must be absolute folders, never a drive, `/`, a home folder or a path with `..`.

## 6. Let bots use them

Settings → Computers → **Bots that may use them**: one switch per bot, MiPi and each purpose bot (not on "Just chat"). Off for every bot until you turn it on. A bot's cobots follow it, including ones it makes later; a side chat never gets computers. A bot's tools change from its next message.

### What bots can do

With its switch on, a bot has eleven tools. Each works only on your own turns, or on work you asked another bot to pass on (never from the relay, or from a reminder or a wake, also through another bot), only while Computers is on (`computer_setup` also says when it is off), and the ones that reach a PC only while it is online; otherwise it says why.

| Tool                  | What it does                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computer_list`       | Your PCs: name, id, online, offline or revoked, their folders, and the folder this chat works in.                                                        |
| `computer_files`      | One folder's entries (files with sizes, folders, links), inside an allowed folder.                                                                       |
| `computer_use`        | Chooses the PC and the allowed folder this chat works in.                                                                                                |
| `read`                | A text file in that folder, up to 2,000 lines or 50 KB at a time. Images and other binary files are refused.                                             |
| `edit`, `write`       | Changes part of a text file there, or writes a whole one. Never through a link. Asks you first (below).                                                  |
| `bash`, `powershell`  | Runs a command there, 2 minutes unless the bot asks for more, 10 at most. On Windows, `bash` needs Git for Windows. Asks you first (below).              |
| `computer_folders`    | Folder names anywhere on the PC (default: home), never what is in them, to find a folder to ask you for. MiPi and purpose bots only; a cobot is refused. |
| `computer_setup`      | How each PC's pairing stands, and the command to pair, update or repair one, for you to run. Never a code. MiPi and purpose bots only.                   |
| `computer_add_folder` | Asks you, on a card with the exact path and computer, to allow one more folder. MiPi and purpose bots only.                                              |

- **One folder at a time.** With one PC paired and one folder allowed, a chat works there without choosing. With more, the bot chooses with `computer_use`, and the choice stays with that chat until it chooses again or you reset the chat. A fork chooses for itself. If the folder is no longer allowed, or the PC was revoked or removed, the next call is refused and lists what there is; MiPi never moves on to another folder by itself.
- **Inside your folders only.** `computer_files` lists in any of the PC's allowed folders, by absolute path without `.` or `..`. `read`, `edit` and `write` work only in the chosen one, and take relative paths too. A path must be inside as asked, and again once the PC has resolved it, so a symbolic link or an NTFS junction can't lead out. This binds the file tools, not commands: `bash` and `powershell` only start in the chosen folder (below).
- **The file tools never read, list or change secrets:** `.env` and its variants, `.dev.vars`, `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.netrc`, `.npmrc`, key files (`id_rsa`, `*.pem`, `*.key`, …), password databases, `AppData` and the like, in any folder.
- **Folder discovery** shows one level of names and hides secret and system folders. With no path given, it starts in the PC's resolved home folder. Links can appear in the listing, and selecting one by path is refused. Settings and `pnpm computers folders` use the same listing.
- **Adding a folder always asks.** The PC confirms it is a real folder, not a link, before the card. If the chat has read anything from outside, the card says so. An approved folder stays until you remove it in Settings.
- **What a PC says is untrusted.** It reaches the model fenced, as data, and a chat that read it can't write memory in that turn. The chat then holds private data from that PC (`computer:<id>`), so a web page opens only at an address MiPi has already seen, and a plug change asks you first, unless you set that tool to **Allow** ([Plugs](plugs.md#permissions)).

### Changing files and running commands

The first time a chat wants to change a file or run a command on a PC, it shows you a card with the PC, its folders and the risk, and you pick **15 minutes** (the default) or **1 hour**. For that long, the chat doesn't ask again on that PC. Reading never needs the card.

- **It covers one chat on one PC.** Another chat, a fork or another PC asks for itself.
- **It ends early** when you stop, archive or reset the chat, press **End now** under the PC in Settings → Computers, revoke or remove the PC, or turn Computers off. Nothing brings it back but a new card.
- **A command already running** when the time is up, or when you press End now, may finish within its own limit (10 minutes at most). Stop ends it at once.
- **A command has your full permissions on the PC.** It can reach anything you can, not only the folders, and what it sends over the network leaves from the PC, where MiPi can't see it.

## 7. Activity

Settings → Computers → **Activity** lists what happened on all your PCs, newest first; **Activity** under a PC lists only that one's. `pnpm computers audit` prints the same rows as JSON: 50 at a time, or `--limit` up to 100, and `--before` with the last row's `id` for the ones before it. Both work while Computers is off, and a removed PC's rows stay, under the name it had (`--computer` takes its id).

| What is listed                                                                                 | How it can end                                        |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Turning Computers on or off; pairing a PC, or pairing it again; revoking and removing one      | done                                                  |
| A PC that signed itself out with `pi-env uninstall`, as revoked                                | done                                                  |
| Folders added or removed in Settings or from the command line                                  | done                                                  |
| A card for a folder, or for changing files and running commands (with how long you allowed it) | approved, denied (also when nobody answered), refused |
| **End now**, once for each chat it ended                                                       | done                                                  |
| Each file read or changed, folder listed and command run by a bot                              | done, refused, failed, not finished                   |
| A call from a reminder, the relay or a cobot that may not make it, with no PC                  | refused                                               |

- **Refused** is one of MiPi's rules, such as a path outside the folder, or a yes that no longer held when you gave it (the chat was stopped, the PC revoked, Computers turned off). **Failed** is the PC: offline, an error, or a command that ended with another exit code than 0.
- **Not finished** (`aborted` in the JSON) is what a call says from the moment it starts. It stays so when you stop the chat, or when a deploy or restart cuts the call off, so a command that may have run is never missing.
- **What a row says:** the tool and the path, or the start of the command, on one line of at most 240 characters. Never a file's contents, what is written into it, what a command printed, a pairing code or a token.
- **A command is shown as it was typed.** A password or key typed into one can be read in the list and in every backup, so don't have bots put one there.
- **It keeps the newest 500 rows** for all PCs together. Older ones go as new ones come in.

Looking at the list of PCs, the setup status or choosing a folder with `computer_use` asks nothing of a PC, so it isn't listed. Neither is a call that found Computers off or named no PC.

## Troubleshooting

| What you see                                             | What it is, and what to do                                                                                                                                                                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Paused**, or "Computers is turned off"                 | The switch is off. Turn it on in Settings → Computers: paired PCs come back within about 30 seconds.                                                                                                                 |
| **Offline**                                              | Paired, but not connected: asleep, off, without a network, or pi-env isn't running. Wake it and run `pi-env status` there; if pi-env stopped, run the install command again.                                         |
| **Revoked: pair it again**, `revoked` in `pi-env status` | It was revoked, or pi-env was uninstalled on it. **Pair again with a recovery code**; the plain install command doesn't bring it back. Activity says which it was.                                                   |
| "… pings woke MiPi" (`fallbackPings` above 0)            | The PC's idle ping isn't the one Cloudflare answers for MiPi, so each one wakes the agent. Press **Check**, and run the install command again if the version differs. If it keeps growing, it is a bug (ledger L25). |
| A console window on Windows                              | The PC still has pi-env's own scheduled task, and closing the window disconnects it. Run the install command again: it hides pi-env for good.                                                                        |
| "the computer has no bash to run it with"                | Install Git for Windows on that PC.                                                                                                                                                                                  |
| Offline for good after pi-env was uninstalled on it      | pi-env 1.10.0 removes itself without telling MiPi: **Remove** the PC here ("Uninstalling pi-env on the PC" above; MIPI-166).                                                                                         |

## Backups and restores

The PC records (id, name, roots), the on/off switch and the activity list are in backups, and so is each bot's switch. Pairing codes, tokens, grants and the time a chat was given to change files are not: after a restore every PC must be paired again (with **Pair again** in Settings, or `--computer <id>`, so it keeps its record).

## Verify (per lane)

- Revoke a PC, then bring it back with **Pair again with a recovery code**: the same ID, name and folders, online again. Do this once on Linux and once on Windows, in a normal (not administrator) PowerShell window.
- Run the plain one-liner again on a paired Windows PC, in a normal PowerShell window: it finishes without `os error 5`, the PC comes back online, and no pi-env window stays open. Restart the PC and sign in: it comes back online by itself, with no window. Then `Stop-ScheduledTask pi-env` takes it offline within a few seconds, and `Start-ScheduledTask pi-env` brings it back with the same ID and folders.
- Ask MiPi on the web to find and add a folder: the card names the path and the computer, and the folder shows in Settings only after you approve.
- Signed out, these each answer `404` with a JSON body, never `index.html` or an owner route:

  ```sh
  curl -si "$MIPI_URL/V1/servers/test" -H 'Accept: text/html'
  curl -si "$MIPI_URL/v1/servers/..%2f..%2fapi%2Fhealth"
  curl -si "$MIPI_URL/v1/servers"
  ```

  ```powershell
  curl.exe -si "$env:MIPI_URL/V1/servers/test" -H "Accept: text/html"
  curl.exe -si "$env:MIPI_URL/v1/servers/..%2f..%2fapi%2Fhealth"
  curl.exe -si "$env:MIPI_URL/v1/servers"
  ```

- Signed out, `GET /api/unlock` is still refused by Access.
- Changing files and running commands, once on Windows and once on Linux, in an allowed folder with nothing in it you need:
  - Ask MiPi to write a file, edit it and run a command, in one message: one card, on a phone and on a computer, with the PC, its folders, and 15 minutes or 1 hour. After the yes all three run, and the next change doesn't ask.
  - On Windows, ask for a `powershell` command too.
  - Start a long command (`sleep 300`) and press **Stop**: it ends on the PC, and the next change asks again.
  - Approve again, then press **End now** in Settings → Computers: the next change asks again.
  - Ask it to write through a symbolic link (an NTFS junction on Windows), and to write `.env`: each is refused.
  - Set a reminder that writes a file there: it is refused, with no card, even while a yes is active.
- In Settings → Computers → **Activity**, after one read, one approved command, one denied card and one **End now**: each is there with its PC and chat, and the command is shown but not what it printed. `pnpm computers audit --limit 5` shows the same rows.
- With two folders allowed, ask for a file without saying where: MiPi chooses with `computer_use` first.
- With a folder set and MiPi's switch on, ask MiPi on the web to read a file there: it answers from the file. Ask it to read `.env` there, or a file outside the folder, or through a link that leads out: each is refused. On Telegram from a reminder, the same ask is refused.
- `pnpm computers folders --computer <id>` lists the home folder's folder names, without `.ssh`, on Linux and on Windows (where `AppData` is hidden too).
- Pair a Linux PC and a Windows PC; `check` answers `exec: { exitCode: 0, output: "mipi-check\n" }` on both (on Windows, through Git Bash).
- Put each PC to sleep and wake it: `list` shows it offline, then online again within about a minute, with no new pairing.
- Reboot each PC: the service starts at login and the PC comes back online.
- Leave a PC connected and idle for an hour, then `list`: `lastAutoPongAt` is within the last minute or so (Cloudflare answered the agent's idle ping without waking the agent) and `fallbackPings` is still `0`. A growing `fallbackPings` means pi-env's ping no longer matches the auto-response byte for byte (ledger L25), so every ping wakes the agent: check the pinned pi-env version. Both reset when the PC reconnects.
- `revoke` drops the connection at once, and `pi-env status` shows `revoked`.
- Turn Computers off: each PC drops at once, `pi-env status` shows it retrying, never `revoked`. Turn it back on: each PC is online again within about 30 seconds, with no new pairing.
