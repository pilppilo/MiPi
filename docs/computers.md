# Your computers

MiPi can reach your own Linux and Windows PCs (MIPI-153). Each PC runs Pi Durable's small helper, `pi-env agent`, which connects out to MiPi over `wss` and keeps that connection open; nothing on the PC is opened to the internet, and MiPi never connects in. While the PC is asleep, off or offline, MiPi says so.

> **Milestone 2 (today): pairing and a check, no tools yet.** A paired PC can be listed, checked (MiPi opens a session, asks the helper who it is and runs `echo mipi-check`), revoked and removed, all from the command line. Reading files in the folders you allow comes in Milestone 3; writing and running commands, under a grant you give for 15 minutes or an hour, in Milestone 4. No bot can use a PC until then, and only on profiles that opt in.

What MiPi will and won't do there is in [`AGENTS.md`](../AGENTS.md) ("The owner's own computers"): only folders you set, never the home folder; a command runs with your full permissions on that PC, and what it sends over the network leaves from the PC, where MiPi can't see it.

Each command below is given for a Linux or macOS shell and for Windows PowerShell. In PowerShell, environment variables are `$env:NAME`, and `curl` must be written `curl.exe` (plain `curl` is PowerShell's own `Invoke-WebRequest`, which takes other options).

## 1. GitHub: the lane's key

Make 32 random bytes in base64:

```sh
node -e "console.log(crypto.randomBytes(32).toString('base64'))"
```

The same line works in PowerShell.

Settings → Environments → `staging` (or `production`) → Environment secrets → Add environment secret: name `MIPI_PC_TOKEN_KEY`, value the key. Use a different key per lane. It signs the PCs' access tokens. Without it the relay doesn't exist on that lane: every `/v1` path answers `404`.

Changing the key later only makes the PCs refresh their tokens (within the hour); it never needs a re-pair. Deleting it turns the relay off. A value that is set but isn't 32 bytes of base64 stops the deploy at its "Check the keys" step, before the backup, so a mistyped key never reaches the lane.

## 2. Cloudflare: let the relay past Access

`pi-env` calls three paths at the root of the address it is given, with its own bearer token. Add two **standalone** Self-hosted applications per lane, like the relay's (`docs/relay.md`): Zero Trust → Access controls → Applications → Add an application → Self-hosted, the lane's hostname, a policy with **Action: Bypass**, **Include: Everyone**.

| Application name        | Path             | Covers                                                 |
| ----------------------- | ---------------- | ------------------------------------------------------ |
| `mipi-staging-pc-token` | `v1/oauth/token` | pairing and token refresh                              |
| `mipi-staging-pc-relay` | `v1/servers`     | each PC's connection and its sessions (`v1/servers/…`) |

No leading slash, no `*`. Every other path keeps Access in front of it. The Worker checks the token itself and answers `404` to every other `/v1` path, in any case.

## 3. Deploy

Merging to `main` deploys staging. A key added after a deploy takes effect on the next one: Actions → deploy → Run workflow → target.

## 4. Pair a PC

From a checkout, with the lane's deploy credentials in the environment (`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`, or `ADMIN_TOKEN` on a lane without Access). Set the lane's address once in `MIPI_URL`, so no command needs `--url` (`--url` still works and wins over it):

```sh
export MIPI_URL=https://mipi-staging.<you>.workers.dev
export CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=…
pnpm computers pair --name "Desk PC"
```

```powershell
$env:MIPI_URL = "https://mipi-staging.<you>.workers.dev"
$env:CF_ACCESS_CLIENT_ID = "…"; $env:CF_ACCESS_CLIENT_SECRET = "…"
pnpm computers pair --name "Desk PC"
```

These last for that terminal window only; set them again in a new one.

It prints a one-time code (15 minutes) and the command for each system. Get `pi-env` 1.10.0 from the npm package `@earendil-works/pi-env@1.10.0`. MiPi is written against that version (ledger L25).

```sh
npm pack @earendil-works/pi-env@1.10.0
tar -xzf earendil-works-pi-env-1.10.0.tgz
cd package/bin/pi-env-linux-x64
```

```powershell
npm pack @earendil-works/pi-env@1.10.0
tar -xzf earendil-works-pi-env-1.10.0.tgz
cd package\bin\pi-env-windows-x64
```

(`tar` comes with Windows 10 and later.)

- **Linux:** `printf '%s' '<code>' | ./pi-env install --gateway <lane URL> --code-stdin --name "Desk PC"`. It installs a systemd user service that starts at login, and turns on lingering so it runs without a session.
- **Windows (PowerShell):** `'<code>' | .\pi-env.exe install --gateway <lane URL> --code-stdin --name "Desk PC"`. It installs a scheduled task at logon. Install Git for Windows first: commands run through Git Bash. Upstream marks the Windows task unvalidated; on MiPi's staging test it connected and came back after a reboot, but it runs in a visible console window, and closing that window disconnects the PC. Leave the window open until the windowless fix lands (MIPI-163).

`pi-env status` on the PC (`.\pi-env.exe status` in PowerShell) shows `relay: connected` once it is in.

## 5. Check, roots, revoke, remove

With `MIPI_URL` set (above). The commands are the same in PowerShell; put a Windows folder in double quotes:

```sh
pnpm computers list                        # each PC: id, name, roots, paired, online; idle pings (below)
pnpm computers check  --computer <id>      # hello (version, os, home) and `echo mipi-check`
pnpm computers roots  --computer <id> /home/me/src/MiPi "C:\Users\me\src\MiPi"
pnpm computers revoke --computer <id>      # its connection drops and its tokens stop at once
pnpm computers remove --computer <id>      # revoked and forgotten
```

A wrong or missing option prints the problem and the usage line and exits with code 2; missing credentials print one line and exit with code 1.

A revoked PC reports `revoked` in `pi-env status` and tries again every 5 minutes. To bring it back, pair it again with `pnpm computers pair --computer <id>`: a code bound to that PC, which keeps its id, name and roots. Roots must be absolute folders, never a drive, `/`, a home folder or a path with `..`.

## Backups and restores

The PC records (id, name, roots) are in backups. Pairing codes, tokens and grants are not: after a restore every PC must be paired again (with `--computer <id>`, so it keeps its record).

## Verify (Milestone 2, per lane)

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
- Pair a Linux PC and a Windows PC; `check` answers `exec: { exitCode: 0, output: "mipi-check\n" }` on both (on Windows, through Git Bash).
- Put each PC to sleep and wake it: `list` shows it offline, then online again within about a minute, with no new pairing.
- Reboot each PC: the service starts at login and the PC comes back online.
- Leave a PC connected and idle for an hour, then `list`: `lastAutoPongAt` is within the last minute or so (Cloudflare answered the agent's idle ping without waking the agent) and `fallbackPings` is still `0`. A growing `fallbackPings` means pi-env's ping no longer matches the auto-response byte for byte (ledger L25), so every ping wakes the agent: check the pinned pi-env version. Both reset when the PC reconnects.
- `revoke` drops the connection at once, and `pi-env status` shows `revoked`.
