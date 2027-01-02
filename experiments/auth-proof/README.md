# MDIST-34 · Better Auth compatibility experiment

**The result is in the [final design review](DESIGN-REVIEW.md), which waits for the owner's approval. MDIST-8 stays on hold until then.** Desktop sign-in moved to MDIST-12 and no longer holds it up. The supported pieces fit together locally. A production installer and account lifecycle would still need substantial MiPi policy. This proof adds no route, table, class, binding or dependency to the application.

## Reproduce

From a checkout of `mdist` with `pnpm install --frozen-lockfile` already run, use Node and a locally installed Chromium-based browser. The first run used Node 24.18. The safety and cost tests have run on Node 22, the version in `.node-version`. React and React DOM come from the checkout. From this directory run

```sh
npm ci --ignore-scripts
npm audit
node proof.mjs
```

The browser defaults to Microsoft Edge. Set the environment variable `BROWSER_CHANNEL` to `chrome` for Chrome. The script uses a temporary directory, random test credentials, a fresh browser context and an internal CTAP2 virtual authenticator. It intercepts requests for `https://owner.test` locally and blocks other browser requests. It removes the databases on exit. The harness needs no account, mail service, hardware authenticator, Vault or Cloudflare credentials. Keep this lab isolated. Its installer header and in-memory reset callback stand in for private channels.

## What ran on Windows x64

| Check                                                   | Observed result                                                                                                                                                                                                       |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node 24.18.0, native SQLite, Better Auth 1.7.32         | Upstream migrations ran. Reopening the file retained the session. A separate database and signing secret rejected that cookie.                                                                                        |
| Local workerd 1.20261201.1, Miniflare 5.20261201.0-beta | A SQLite Durable Object using Drizzle 0.45.4 and Better Auth's minimal entry accepted the upstream SQLite DDL. Restarting workerd with the same persistence directory retained both the claim and the session.        |
| First claim on both                                     | Missing or incorrect installer capability failed. Two concurrent authorized submissions returned 200 and 409. A different email could not register afterward.                                                         |
| Login on both                                           | Wrong password failed. Correct password produced an HttpOnly, Secure, SameSite=Lax cookie. A session lookup returned the owner. Foreign origins including the simulated desktop origins were denied.                  |
| Recovery on Node                                        | A private callback captured Better Auth's reset token without email. Reset changed the password, revoked the existing session and rejected token replay. The earlier password failed and the replacement succeeded.   |
| WebSocket in the DO                                     | Wrong origin failed. Tagging the socket with the session ID and explicitly closing that tag on logout delivered 4401 and denied reconnection. Better Auth alone does not manage MiPi sockets.                         |
| Bundled React 19.3.1 test client, Edge 159.0.4402.78    | A preloaded HTTPS session enrolled a virtual passkey using @better-auth/passkey 1.7.32 and @simplewebauthn/browser 14.2.0. After logout, a user-verified assertion established a fresh session. Reuse returned a 4xx. |
| Access policy simulation                                | Passing a failed outer verification to the wrapper denied a valid Node session. No actual Access login, JWT verification, service token or redirect was exercised.                                                    |

The nested npm lock pins the lab dependencies. `npm audit` reported zero known vulnerabilities when installed on 2026-12-29. Repeat before every evaluation.

## Runtime and cost

A single warm password sign-in on a busy Windows host took 262 ms wall time and 125 ms process CPU in Node. The local workerd request took 367 ms wall time in that run. These samples include the handler and storage. The parent Node CPU counter cannot measure workerd. The minified standalone server bundle was about 974 kB before compression. This excludes MiPi, the test client and any production integration. The browser-targeted bundle imports `node:async_hooks` and `node:crypto`. The installed password utility uses scrypt with N = 16384, r = 16, p = 1 and a 64-byte output. Under the `workerd` condition the bundle uses the native one from `node:crypto`; only the plain browser export is JS. No password parameters were reduced.

[Workers Free](https://developers.cloudflare.com/workers/platform/limits/) lists 10 ms CPU per invocation. [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/) list 30 seconds of CPU by default per request. Measure them separately. The [Node compatibility documentation](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) describes default enablement at the checkout's compatibility date. The imports still matter for runtimes without those APIs.

A local pass cannot establish deployed Free compatibility. [Distribution rules](../../docs/mdist.md) prohibit deployment from this branch. On a separately authorized disposable Free installation, keep the outer Worker thin and run authentication in the object. Record cold and warm CPU, wall time, peak memory, SQLite reads and writes, throttling and errors separately for claim, valid and invalid passwords, passkeys, session lookup and recovery. Exercise bursts and check whether model turns, alarms and sockets are delayed. The isolated run below covers part of this list.

## Free plan cost

This branch repeats the original run with the [OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt) 32 MiB scrypt profile (N = 32768, r = 8, p = 3). The controls and Better Auth's password callbacks use the same settings. Only the cost harness overrides Better Auth's defaults. Its synthetic accounts are disposable. The original Windows and Linux timings below refer to the default hash. The new run records HTTP outcomes separately from sampled CPU events. No inference about the CPU ceiling follows from a different control failing.

Cloudflare's pages leave the deciding number open. [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/) list 30 seconds of CPU per request, and also say objects have the same per-invocation limits as Workers, which is 10 ms on Free. `cost.mjs` settles it with a throwaway Worker.

```sh
node cost.mjs                        # every step locally; deploys nothing
node --test cost-report.check.mjs    # the log reader and the verdict
node cost.mjs --deploy <account id>  # deploys, measures, deletes
```

**Before the deployed run**

1. Use a Cloudflare account on the Free plan with no MiPi in it. The script stops if it finds a Worker named `mipi` or `mipi-staging`. On a paid account the result means nothing.
2. Open **Workers & Pages** there once, so the account has its `workers.dev` address. Copy the account id from that page.
3. From the root of the checkout, sign in under a name of its own, which leaves the usual Wrangler sign-in alone: `pnpm exec wrangler auth create mdist-34`.

**What it does.** It asks for a typed yes, deploys `mdist-34-auth-cost` with random secrets and a made-up owner, sends about 420 requests, and reads the CPU time and outcome of each from Cloudflare's own log. Every request needs a random key, so nobody else can use the Worker. It is deleted at the end, also after an error or Ctrl+C. If that fails, the script prints the command to run. `cost-owasp-results.json` holds steps, times and outcomes only. Afterward, `pnpm exec wrangler auth delete mdist-34` removes the sign-in.

**How to read it.** Check all 30 expected responses separately for each sign-in method, wrong passwords and session checks. The burst is intentionally unthrottled to measure contention. CPU rows may be missing when the tail is sampled.

**Known from the local run (Linux, Node 22).** All steps pass. One password sign-in takes about 56 ms, a session check 2 ms and a passkey sign-in 3 ms. During ten sign-ins at once, other work in the same object waited about 0.4 seconds, because the hash holds the object's only thread. Sign-in kept in the agent's object would hold up the whole agent. An object of its own, which the restore section below calls for, can share the agent's thread, so sign-in attempts need a strict limit before the hash runs either way.

**Not covered:** peak memory (only an out-of-memory outcome would show), rows read and written, a cold start on its own, recovery, and rate limits.

### Isolated Cloudflare run on December 30, 2026

The 32 MiB profile returned all 30 expected responses for each of valid passwords, incorrect passwords, simulated passkey assertions and session checks. Median wall times were 322, 304, 68 and 35 ms respectively. Median CPU in the object was 232, 235 and 4 ms for the first three (10, 6 and 2 events). **No CPU was measured for session checks:** the only two events logged came from the Worker in front. The standalone native hash hit the CPU limit once in 30 attempts in the Worker and never in the object. Other work in the same object took 2,244 ms during ten unthrottled sign-ins versus 33 ms idle. Keep the pre-hash limit. The saved run has 414 requests and 193 sampled log events. The account listed zero Workers after cleanup.

## Restore, first claim and rate limits

```sh
node --test safety.mjs reset-safety.mjs access-safety.mjs    # local only; needs the checkout's own `pnpm install` too
```

GitHub runs them on Linux and Windows (`.github/workflows/sign-in-safety.yml`) on pull requests that change this folder, the Worker's code or its packages.

`owner.mjs` is the policy MiPi would add around Better Auth. `safety-worker.mjs` runs it in workerd beside the real `MipiAgent`, once in an object of its own and once in the agent's object. An interruption is a real one: workerd is stopped, or the object is aborted at a named point, and started again on the same files.

**Restore decides where sign-in lives: in an object of its own.**

- **In the agent's object, a restore erases the owner.** `restoreBegin` calls `deleteAll()`, which takes the sign-in tables along. The `app_private_` prefix keeps them out of the backup, so nothing brings them back. After the first step nobody is signed in to finish the restore, and whoever holds the installer's proof can claim the installation.
- **In its own object, owner access survives and the signed-out session stays revoked through** a finished restore and one stopped after each step. The same session finishes it, and a device signed out after the backup stays out.
- **Changing `restoreBegin` to spare the sign-in tables would not be enough.** `restoreBookmark` rolls back [the entire database](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api) of its object, so sessions ended and reset values used since the bookmark would come back. This one is read from the documentation: bookmarks don't exist in local development.

A separate object does not keep sign-in bursts away from the agent: two objects in one isolate share its thread. The limits below do that. It costs one more object call per session check, needs its own way to close the agent's sockets (below), and adding the class is one-way.

**First claim.** An owner row, written last, is what makes an installation claimed. Until then nothing signs in, and each attempt first clears what an interrupted one left. A refused claim, a crash at any of four points and eight claims at once all end with one working owner or a claim that can be tried again.

**Rate limits.** Both are stored, are checked before the hash, and survive a restart. A refused attempt writes nothing.

- Per address, from `cf-connecting-ip` only. `x-forwarded-for` is ignored. A local runtime must not trust either header.
- Over the whole installation, so many addresses together are limited too. **An attacker can use this one up and keep the owner's password from working.** A passkey still gets in, which the test checks, and a reset is outside it as well.
- One password is checked at a time. Others get 429 and `Retry-After: 1` instead of a place in a queue. The body is read first, so a slow sender holds nothing.

**Not covered:** bookmark restore on Cloudflare, the limits' real values, rate limits on the installer's proof, wrong-order restores between the two objects, and the local runtime. The installer's proof in `owner.mjs` is a fixed secret without a limit, a stand-in for tests of the claim itself. **MDIST-8 must use the ownership check of the next section instead,** also for a first setup with a password.

**While the agent refuses to start.** With stored data from a newer build, the agent answers chats with 503. Sign-in is not affected: the owner signs in, sees the reason in the admin status, signs a device out, and restores a backup, after which the agent opens. Everyone else still gets 401, and the installation can't be claimed again.

**Settings.** The agent runs as a new installation does since MDIST-6: no `MIPI_OWNER` and no `MIPI_TIMEZONE`, under the default agent id. The lab blocks every outbound request.

## Open chats end with their session

`chats.mjs` closes a session's chats with `4401`, whatever ended it: signing out, removing the device, a reset, or running out of time. Other sessions' chats stay open.

- **Ending a session writes it down.** Sign-in and the agent are two objects, so no single step covers both. A SQLite trigger on the session table notes each deleted session in the same write, because Better Auth deletes sessions of its own accord as well. The note goes once the agent has answered.
- **An alarm does the rest.** It is set before the deletion or in the same transaction, so after a crash the chats still close with no request to wake the object. If the agent can't be reached it is asked again, after 1 second and then less often, up to every 5 minutes. The same alarm ends sessions that run out, and none is left when nobody is signed in. A stranger's sign-out sets none.
- **Each chat carries its session as a socket tag,** which outlasts hibernation. The Worker sets it and overwrites what a client sends.
- **A chat is checked twice:** before the agent sees it, and once the agent has the socket. A session that ends in between had nothing to close yet, so the second check refuses the chat.
- **`close` alone doesn't stop a client.** The unmodified agent carried out a settings change sent by a client that had ignored its `4401`. The lab's agent drops whatever arrives on a socket that is no longer open, also after hibernation, and what other chats cause isn't sent to it. **MDIST-8 must do the same in `MipiAgent`,** along with adding the tag where it accepts the socket.

**What remains:** until the agent can be reached, its chats stay open. A session renews only when it is checked, and an open chat doesn't do that, so with Better Auth's default of 7 days a tab left open is signed out after that. MDIST-8 has to choose the times. The web client has to show sign-in on `4401` and not reconnect. All of this ran locally. On Cloudflare, whether a socket that is closing still says so after hibernation is untested, so MDIST-8 should also mark the socket's attachment as signed out.

**Since MDIST-8's first step,** `MipiAgent` itself tags chats, drops what a signed-out one sends and stops its updates (`src/agent/chat-sessions.ts`). The lab only answers whether a session counts. So `latency.mjs` and `validate.mjs` no longer repeat their runs with a session checked only at connection: use `165bb4b` for that.

## Cloudflare Access alongside sign-in

`access-gate.mjs` puts Access in front of everything, and it only ever takes away. It verifies each login once, with the application's own code (`src/worker/access.ts`). `access-safety.mjs` signs the logins itself, so **no real Access team, application or login was involved.**

- **The owner needs both** an Access login of the owner's address and a MiPi session. A session without Access gets nowhere, not even to sign-in.
- **An Access login alone opens nothing,** also on a fresh installation. Setup still takes the ownership check below.
- **Refused:** forged, unsigned, expired and early logins, another application, team or person, and another service token.
- **Half-set Access refuses everything.** The application today takes it for off, and falls back to its other lock.
- **The service token** reaches status, export and restore with no owner signed in, also in maintenance and while the agent refuses to start. It opens no chat, sign-in or reset. **A backup holds the chats, so the token can read them that way.**
- **Backup and restore by the owner** now need the installation's own `Origin`, since the cookie goes along by itself.
- **Reset works with Access on.** It takes the Access login, the browser's proof and the hosting account.

**What remains:**

- **The command line reset can't pass Access.** It asks the installation for its name without a login, stops there and saves nothing. Real Access answers with a redirect to its sign-in page, not the 401 of the test, so the helper would stop with a bare network error. It needs a clear message. The dashboard way works. MDIST-8 has to decide: let the helper sign in through `cloudflared`, or point to the dashboard.
- **Ending an Access login doesn't close open chats.** Access is checked when a chat opens, as in the application today. Removing someone in Access closes nothing; signing the device out in MiPi does.
- **An installation that has only Access today** has no MiPi owner, so this locks it until sign-in is set up with a reset.
- **The application's service token reaches more than here:** all of `/api/admin/*`, so also pairing computers (`gateways`), `events` and `restore-bookmark`. Scripts use each of them today (`scripts/computers.ts`, the heartbeat, the restore workflow). MDIST-8 has to decide route by route, and pairing is meant to be the owner's own.
- **The owner's admin reads are GETs in the application,** and browsers leave `Origin` out of a same-origin GET. Check `Sec-Fetch-Site` there, and refuse a wrong `Origin`. The lab's calls are all POST.
- **`MIPI_ACCESS_SKIP` isn't part of this.** The application refuses it outside local development, and MDIST-8 has to keep that check also when Access is off.
- **Access as the only sign-in** is a separate decision (MDIST-8). Nothing here allows it.
- **Not covered:** a real Access login and redirect, the bypass paths (health, Telegram, relay, computers, plugs), and Cloudflare itself.

## Setting up and resetting sign-in (MDIST-37)

One ownership check (`reset.mjs`) serves the first setup, a lost sign-in, a changed address and a move. It replaces the recovery codes and the installer's tickets of the earlier proof. `lifecycle.mjs` is the sign-in around it, now with a password as an optional second way in. `reset-safety.mjs` tests the nine rules of the issue.

**How it works.** A browser asks. MiPi answers with a proof, in a cookie that no script can read, and a value to show. The value is `mipi-reset.<installation>.<expiry>.<digest>`. Whoever controls the installation saves it as the secret `MIPI_RESET_OWNER`. From then on that browser, and no other, can create a passkey, for one hour from when it asked.

- **Asking writes nothing.** The value is worked out from the cookie again on each request, so strangers can ask as often as they like. Only a value that came through the setting is stored.
- **Confirming the passkey is one transaction.** It uses the value up, ends all earlier passkeys, the password and every session, and writes the notices. Until then everything old keeps working. What the old owner had under way at that moment is refused.
- **A setting that is no good is ignored.** Absent, malformed, run out, already used, or another installation's: nobody gets in, and a good value from before stays good. A newer good value replaces the earlier one for good.
- **The object decides, from what it stored.** Versions that take turns during a rollout, with the old setting or none, change nothing. Everyone but the browser with the proof hears "pending", whatever the setting holds.
- **The installation's name covers its address,** because passkeys work on one address only. A value asked for at the old address does nothing at the new one.

**Dashboard.** `reset-page.mjs` is what the page does, without its looks: the value, the Worker, the name of the secret, the steps, the warning to paste only a value just copied from here, and waiting with growing pauses. An older version, an error or no answer all count as "not yet". A reload goes on with the same value.

**Command line.** `reset-cli.mjs` saves the value with Wrangler and opens a link.

- The link alone opens nothing. The page also asks for a code of 8 characters that only the terminal shows. The first browser with both gets a proof of its own, and after that the link is worth nothing.
- The value goes to Wrangler on stdin. The link is in no argument, output or log: the browser is given a file only this user can read, which is deleted once the page was opened. Without a real terminal the helper refuses to run.
- **Wrangler creates a new Worker when it is told to save a secret in one that doesn't exist** and nobody is there to answer. The helper lists the Worker's secrets first, which should fail then. The stand-in for Wrangler fails that way in the test, and real Wrangler 4.171.0 did in the Cloudflare run. The whole helper was not run with the real one.

**Notices** (`notices.mjs`). Each channel is asked again on its own until it answers, also after a crash with no request to wake the object. A notice can arrive twice, so it has an id. The web shows its own from storage, and it can't be dismissed there.

**The Vault.** MDIST-29 isn't built, so the test uses a stand-in: a value under a master password, unlocked for one session. The reset ends the session, and with it the unlock. MDIST-29 has to tie its unlock to the session too.

**With only a password.** The same proof can set a password instead of a passkey, at first setup and at a reset, with the same single transaction. It doesn't wait for the one-at-a-time check, which strangers can keep busy.

**What remains:**

- **No real browser or physical passkey was used.** The rollout of a saved value ran on Cloudflare (below). Two versions side by side and the opening of the file are simulated.
- **Telegram and push are stand-ins.** MDIST-8 connects the real ones, and has to drop a notice for a channel that isn't set up or is gone for good (a push subscription that ended, a blocked bot), or it is retried forever.
- **On Windows, a file's mode does nothing.** That the link's file is private there relies on the user's own temporary folder.
- **On the web, only someone who signs in sees the notice.** If someone else did the reset, the owner's open chats close and ask for a sign-in that no longer works. Telegram and push are what tells them.
- **The desktop app and headless provisioning** aren't built. For the second, the tooling must read the installation's name from `GET /reset` after the first deploy, since the value contains it.
- **The address must come from the installation's settings,** not from the request, or a Worker that answers on several addresses would take values for each.
- **Accepted:** whoever controls the hosting account can reset the owner, and a scammer can still try to get their own value pasted.

## Limits on strangers, and several devices

**Limits.** No request waits for another, so a slow or flooding stranger holds nothing.

- Asking for a reset, its status and trying a link are not limited and write nothing. Proofs are 192 random bits. A link's code is 40 bits, and guessing it needs the link as well.
- A sign-in challenge is what a stranger can make the object store, with the count of who asked. Each allows one signature check, right or wrong. Each IPv4 address or IPv6 /64 is limited, in storage, and at most `networks` of them are remembered: past that the oldest counts go. Over all addresses nothing is refused: past `pending`, the oldest sign-in challenges go. Enrollment challenges stay.
- Passwords are limited per network and over the installation before the hash, one at a time. Strangers can use that up. A passkey and a reset still work.
- **What remains:** someone on the owner's own address can use up its limit, and many addresses together can overtake a sign-in that is under way, for as long as they keep flooding. Open sessions and resets still work. The password policy in `owner.mjs` has the same cap on counts, but none on its stored passkey challenges. Every request also counts toward the Free plan's daily quotas, which code in the object can't prevent.

**Several passkeys.** A sign-in from the last five minutes can add a passkey, remove one, or set the password. Each session belongs to the passkey or password it came from.

- Removing a device ends its passkey, its sessions, and a sign-in or enrollment it has under way. The last passkey can't be removed. A new password ends the sessions of the old one.
- **What remains:** someone who can unlock a lost device can sign in freshly and add a passkey of their own before it is removed. It shows in the list with its time. They can also remove the owner's other devices and set the password. A reset ends all of that.

## Where sign-in lives (MDIST-39)

**Give sign-in a Durable Object of its own, in MiPi's own Worker. Don't give it a Worker of its own yet.** Close a chat when its session ends, in either case. **Whether to also check the session with every message is open:** checking only at connection leaves a signed-out chat able to act until the close arrives. The case for its own object is about safety, proven here. On Cloudflare it also kept chat responsive during a password burst, but only with the session checked at connection (run of January 1, 2027, below). **Moving the hash into an object of its own is the proposed way to have both.**

```sh
node latency.mjs                                          # 10 rounds, writes latency-results.json
node latency.mjs --default-hash --rounds 6                # Better Auth's own, lighter hash
node latency-recovery.mjs                                 # a reset; SIGN_IN_WORKER=1 for the other layout
SIGN_IN_WORKER=1 node --test safety.mjs reset-safety.mjs access-safety.mjs
```

**What is compared.** MiPi's real agent in local workerd, with a scripted model and a made-up owner, from `mdist` at `aacd41d`. Sign-in sits in the agent's own object (the control), in an object of its own, or in a Worker of its own. A fourth arm sends the flood to a second workerd process. No installation can be laid out that way; it shows what a thread of its own would give. Each round starts fresh and runs every arm in a rotated order. Run on Linux, Node 22.24.0, 2 cores of an Intel Xeon at 2.10 GHz.

**Measured, OWASP 32 MiB hash.** Median milliseconds over 10 rounds. Every sample, P95, range and the paired differences against the control are in `latency-results.json`.

|                                             | Same object  | Own object    | Own Worker    | Second process |
| ------------------------------------------- | ------------ | ------------- | ------------- | -------------- |
| Chat turn, idle                             | 16           | 16            | 17            | 16             |
| Chat turn, during a volley of 10 sign-ins   | 499          | 498           | 506           | 21             |
| Chat turn, during one attempt after another | 256          | 255           | 255           | 17             |
| Reconnect, idle                             | 3.6          | 3.7           | 3.8           | 4.3            |
| Reconnect, during a volley                  | 484          | 482           | 480           | 6.9            |
| Password sign-in, wall / CPU                | 244 / 243    | 242 / 241     | 243 / 241     |                |
| Passkey options, wall / CPU                 | 3.9 / 3.5    | 4.1 / 3.5     | 3.5 / 2.8     |                |
| Passkey verification, wall / CPU            | 6.4 / 6.4    | 6.6 / 6.3     | 6.6 / 7.1     |                |
| Valid session, wall / CPU                   | 3.4 / 2.4    | 3.4 / 2.4     | 3.2 / 2.6     |                |
| Revoked session, wall / CPU                 | 3.7 / 2.7    | 3.5 / 2.6     | 4.0 / 3.1     |                |
| Sign-out until the chat closes              | never closes | 8.2           | 8.1           |                |
| Reset: ask / status / confirm               | can't run    | 3.7 / 25 / 49 | 3.7 / 24 / 53 |                |

CPU is what the whole local workerd process used, per call, over batches of five. It is not Cloudflare's CPU time. Reset times are from 20 resets each, without the restart that saves the value.

- **Locally, the layout makes no difference to the stall.** One local workerd runs all of it on one thread. Only the second process escapes it.
- **The gate works, but doesn't remove the stall.** Two of the ten in every volley were hashed, and the chat waited for both. A steady stranger got about four hashes a second until the installation's limit would stop them. That limit times the hash time is the most one window can take: 20 a minute would be about 5 seconds of one thread (an estimate).
- **A lighter hash shortens the stall and weakens the hash.** With Better Auth's own (N=16384, r=16, p=1; 83 ms CPU) a volley cost 180 to 184 ms and a steady flood 97 ms (`latency-results-default.json`). The limits and the one-at-a-time gate were the same.
- **Checking every message** added no delay that stands out from the noise (a message round trip 0.9 to 1.1 ms in the object, 0.8 to 0.9 ms in the Worker), with nobody signing in.

**Checked at connection or with every message.** Sign-out deletes the session first and tells the agent just after. With that made to fail three times, which kept a chat open for about 7 seconds, a command from it was **carried out** when the session is checked only at connection, and refused when every message is checked (`validate.mjs`, local). With delivery working, neither carried it out. Retries back off up to 5 minutes, so the gap can be longer. Checking every message has two limits:

- It refuses what the chat sends, not what the agent pushes to it. Updates still reach that chat until it is closed.
- The agent has to ask the sign-in object, which may be busy hashing. So it may bring back the stall that an object of its own would avoid. This is an inference; local workerd can't show it.

**Calls between objects,** counted from the code:

|                                     | Same object            | Own object or Worker |
| ----------------------------------- | ---------------------- | -------------------- |
| Sign-in or session check            | 1                      | 1                    |
| Opening a chat                      | 3                      | 3                    |
| Each message, checked at connection | 0                      | 0                    |
| Each message, checked every time    | 0                      | 1                    |
| Signing out                         | 1, and chats stay open | 2                    |

**Bundles,** minified and gzipped lab builds, not what Wrangler uploads: MiPi's Worker 824 KiB, sign-in alone 276 KiB, both in one 1,102 KiB. A Worker of its own keeps those 276 KiB out of the agent's start.

**Why an object of its own.** A restore of the agent erases an owner kept in its storage, and the agent's object has no alarm to spare for closing chats (see above). All 83 tests also pass with sign-in in a Worker of its own (`SIGN_IN_WORKER=1`), covering expiry, sign-out, removal, reset, restore, Access and the locked Vault stand-in.

**Why not a Worker of its own.** It measured the same, and it means a second deploy, a second set of secrets and bindings in both directions, which also makes a one-click install harder (an estimate, not tried). Cloudflare says a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) runs both Workers on one thread by default. This lab binds the other Worker's Durable Object instead, which that sentence doesn't cover.

**What Cloudflare may do differently.** Its [architecture guidance](https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/) says an object is usually the only one in its isolate, but that different objects are not promised separate ones. So an object of its own may well escape the stall in production. `validate.mjs` measured that: see the run below.

## Validating on Cloudflare (MDIST-34, MDIST-37, MDIST-39)

```sh
node validate.mjs                        # rehearses every step locally; deploys nothing
node validate.mjs --deploy <account id>  # deploys five throwaway Workers, measures, deletes them
```

**Only on the owner's word.** It needs the same disposable Free account and `mdist-34` Wrangler sign-in as "Free plan cost". It stops if the account has a MiPi in it, asks for a typed yes, and deletes the Workers at the end, also after an error or Ctrl+C. Every request needs a random key. The model is a script inside the Worker, so no provider key is needed. The local rehearsal passes. **It ran on Cloudflare twice on January 1, 2027:** first with four Workers, then with all five, `mdist-39-lab-split` included. Both runs are below, and no further one is planned. Where no browser can reach this computer, sign in with `wrangler login --device` and set `LAB_PROFILE=default`. Behind a proxy, also set `NODE_USE_ENV_PROXY=1`.

| Issue    | What it answers                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MDIST-39 | Chat turns during volleys and floods in all four layouts on Cloudflare, with sessions checked at connection and with every message, and sampled CPU; whether a command sent right after sign-out is carried out, with delivery working and failing; whether only one password is checked at a time; whether updates made by another chat still reach a signed-out one until it is closed, in both ways of checking |
| MDIST-34 | CPU of a session check, first measured in the run below; whether a message from a signed-out chat client still arrives after 90 idle seconds and is dropped, and whether the object had started over by then                                                                                                                                                                                                       |
| MDIST-37 | Whether real Wrangler says a missing Worker is not found when asked for its secrets; how long a saved value takes to roll out, and from asking to being signed in again, without a person's own time; that a reset ends the earlier session                                                                                                                                                                        |

**Reading the result.** `FAIL` exits with 1. `????` means the run couldn't tell and exits with 2: nothing reached the object, the object had not started over, a hash ran during fewer than half of the chat turns, or Wrangler failed for another reason. `saw` is a measurement with no expected answer. Whether a hash ran is worked out from when the client got each answer, so it is an inference: a turn counts only if a hash covers at least half of it, less the time by which answers vary.

**What the proposed layout must show** (`validate-verdict.mjs`, tested by `node --test validate-verdict.check.mjs`). Over all rounds, chat during volleys and floods may be at most **40 ms slower than idle at the median and 80 ms at p95**, in both ways of checking a session. The gate must refuse at least half of **every** volley. By these limits the run of January 1, 2027 passes the layouts that stayed fast and fails those that stalled. Locally the speeds are only shown: one thread runs everything there, so each layout is slow.

If a Worker can't be deleted or checked at the end, the run fails and names it.

The passkeys are simulated. A deployed run saves `validate-results.json`: steps, times and outcomes only. CPU rows can be missing where Cloudflare samples its log, and calls between objects have none: those are unknown, not zero.

**Still the owner's, by hand:**

- A reset through the dashboard and through `reset-cli.mjs`, with a real browser and a physical passkey, best by a newcomer. That needs an installation left up for it, which this script doesn't do.
- A real Access application.
- A bookmark restore, and choosing the limits' real values.

**When:** those three before release, not before MDIST-8 starts. What MDIST-8 itself has to prove is in the [final design review](DESIGN-REVIEW.md).

### Run on Cloudflare, January 1, 2027

A new, empty account with no paid subscription, PR #312 at `a9361bc`, three rounds of 20 chat turns per cell. Nothing failed and nothing was left unclear. The four Workers were deleted, and a separate API check found no Workers and no objects. Two things differed from the script: the Wrangler profile, and the reset steps ran first. The client sat behind a proxy, so compare the columns and not the times themselves. Raw data: `validate-results.json`.

| Median chat turn, ms               | Idle | Volley of 10 | Steady flood |
| ---------------------------------- | ---- | ------------ | ------------ |
| Same object, checked at connection | 131  | 1,729        | 432          |
| Own object, checked at connection  | 136  | 102          | 135          |
| Own object, checked every message  | 134  | 1,884        | 471          |
| Own Worker, checked at connection  | 141  | 110          | 141          |
| Own Worker, checked every message  | 141  | 1,801        | 460          |

- **An object of its own took the stall away.** A Worker of its own showed no clear further gain.
- **Checking every message brought it back,** since the chat waits for the object that is hashing.
- **The one-at-a-time gate refused nobody.** Each of the 600 attempts per row was hashed. Locally most are refused. The likely cause, not proven: the hash blocks the thread, so the next request starts only once the gate is open again. The stored limits were out of reach in this lab and weren't tested.
- **Session check:** median 2 ms CPU in the object, 5 ms at most (55 sampled events). **Password sign-in:** about 193 ms.
- **A signed-out chat that ignored its close** sent a message after 90 idle seconds. It arrived at an object that had started over, and was dropped.
- **Reset:** a saved value was ready after 4.4 s, twice. The earlier session was refused.

## The hash in an object of its own (MDIST-39)

**The preferred design for MDIST-8 (the owner, January 2, 2027 UTC), although the Cloudflare run was inconclusive:** sign-in in its own object, the session checked with every message, and the password hash in a third object (`hasher.mjs`). The sign-in object then waits for an answer and not for its own thread, so it can go on answering session checks.

```sh
node --test safety.mjs                                                  # includes the hasher's own tests
HASH_APART=1 node --test safety.mjs reset-safety.mjs access-safety.mjs  # every test with the hash apart
```

- **Shown locally:** with a hasher made to wait, a session check is answered and a second password gets 429 before the first is done. So the gate holds again in this layout.
- **A hasher that crashes or doesn't answer in 10 seconds lets nobody in.** The attempt ends with an error, open sessions go on, and the next password is checked. A claim that fails this way leaves nothing behind.
- **It stores nothing,** and no route leads to it. The password and its stored hash pass through it, inside the same Worker.

- **The reset flow uses it too,** for setting and checking a password. Until the final review it ignored the hasher, so earlier runs with `HASH_APART=1` didn't cover that flow.

**Second run on Cloudflare, January 1, 2027: inconclusive, not a pass** (PR #313 at `449d205`, test account, everything deleted afterward). In one of three rounds, checked at connection, a hash overlapped only 7 of 20 chat turns, and 10 are needed. The pooled medians against idle were 49 ms faster to 5 ms slower, and p95 was 49 to 5 ms faster, all inside the limits. That doesn't override the round. In all 120 volleys at least 7 of 10 passwords were refused. The numbers are on MDIST-39; the raw file isn't committed. Cloudflare doesn't promise separate threads, and local workerd can't show it.

**Cost:** one more Durable Object class, which is one-way, and one more object call per password attempt.

**Updates still reach a signed-out chat while closing it fails.** In the local rehearsal another chat kept renaming a bot after the sign-out. With closing made to fail, the signed-out chat was told of all 67 changes until it was closed 7 seconds later, in every layout and although each message is checked: that check looks at what a chat sends, not at what it is sent. With closing working, it was told of none. The [final design review](DESIGN-REVIEW.md) proposes that the agent asks before it sends, and MDIST-8 has to prove it.

## Remaining decisions

- **Setup and reset.** Try the Cloudflare steps for real, with a newcomer. Choose the limits' real values. The lab requires an `Origin` header on every request, which browsers leave out of a same-origin GET. The passkey-only experiment is independent of password reset.
- **Storage.** The DO adapter disables Drizzle transactions because asynchronous operations do not fit the synchronous SQL transaction in this harness. No claim of crash atomicity, schema upgrades, Pi transaction isolation or backup safety follows. Keep sessions, verification records, installer material and signing keys out of exports. Validate reset and challenge consumption under concurrency on the DO before selecting the adapter.
- **Desktop (MDIST-12).** The bundled client is a tiny React fixture. It starts with a supplied cookie in a same-origin browser. No Tauri shell, WebView2, WKWebView, WebKitGTK, native credential store or packaged MiPi client ran. Rust and Cargo were unavailable. The origin denials show why direct desktop requests cannot use this policy. Test a narrowly scoped native transport with an installation-specific session held in OS storage and system-browser enrollment bound to that installation. Compare with isolated webview sessions on each OS. Test profile switching, wrong-process port reuse, Access redirects, locked storage, restarts and revocation. Never rely on localhost port numbers to partition cookies.
- **Account and Vault.** Keep one owner per installation. Access supplements the installation session (above); try it with a real Access application. Test physical authenticators. Keep the account secret, Vault master password, wrapped keys, relay signing and computer enrollment independent. Sign-in and recovery must grant no implicit Vault unlock.
