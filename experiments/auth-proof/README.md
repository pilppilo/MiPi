# MDIST-34 · Better Auth compatibility experiment

**Keep Better Auth on the shortlist. Keep MDIST-8 on hold for native transport and the remaining recovery checks.** The supported pieces fit together locally. A production installer and account lifecycle would still need substantial MiPi policy. This proof adds no route, table, class, binding or dependency to the application.

## Reproduce

From a checkout of `mdist` with `pnpm install --frozen-lockfile` already run, use Node 24.18 and a locally installed Chromium-based browser. React and React DOM come from the checkout. From this directory run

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

**Known from the local run (Linux, Node 22).** All steps pass. One password sign-in takes about 56 ms, a session check 2 ms and a passkey sign-in 3 ms. During ten sign-ins at once, other work in the same object waited about 0.4 seconds, because the hash holds the object's only thread. In MiPi that object is the whole agent, so sign-in attempts need a strict limit before the hash runs.

**Not covered:** peak memory (only an out-of-memory outcome would show), rows read and written, a cold start on its own, recovery, and rate limits.

### Isolated Cloudflare run on December 30, 2026

The 32 MiB profile returned all 30 expected responses for each of valid passwords, incorrect passwords, simulated passkey assertions and session checks. Median wall times were 322, 304, 68 and 35 ms respectively. Median CPU in the object was 232, 235 and 4 ms for the first three (10, 6 and 2 events). **No CPU was measured for session checks:** the only two events logged came from the Worker in front. The standalone native hash hit the CPU limit once in 30 attempts in the Worker and never in the object. Other work in the same object took 2,244 ms during ten unthrottled sign-ins versus 33 ms idle. Keep the pre-hash limit. The saved run has 414 requests and 193 sampled log events. The account listed zero Workers after cleanup.

## Restore, first claim and rate limits

```sh
node --test safety.mjs    # local only; needs the checkout's own `pnpm install` too
```

`owner.mjs` is the policy MiPi would add around Better Auth. `safety-worker.mjs` runs it in workerd beside the real `MipiAgent`, once in an object of its own and once in the agent's object. An interruption is a real one: workerd is stopped, or the object is aborted at a named point, and started again on the same files.

**Restore decides where sign-in lives: in an object of its own.**

- **In the agent's object, a restore erases the owner.** `restoreBegin` calls `deleteAll()`, which takes the sign-in tables along. The `app_private_` prefix keeps them out of the backup, so nothing brings them back. After the first step nobody is signed in to finish the restore, and whoever holds the installer's proof can claim the installation.
- **In its own object, owner access survives and the signed-out session stays revoked through** a finished restore and one stopped after each step. The same session finishes it, and a device signed out after the backup stays out.
- **Changing `restoreBegin` to spare the sign-in tables would not be enough.** `restoreBookmark` rolls back [the entire database](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api) of its object, so sessions ended and recovery codes used since the bookmark would come back. This one is read from the documentation: bookmarks don't exist in local development.

A separate object does not keep sign-in bursts away from the agent: two objects in one isolate share its thread. The limits below do that. It costs one more object call per session check, needs its own way to close the agent's sockets, and adding the class is one-way.

**First claim.** An owner row, written last, is what makes an installation claimed. Until then nothing signs in, and each attempt first clears what an interrupted one left. A refused claim, a crash at any of four points and eight claims at once all end with one working owner or a claim that can be tried again.

**Rate limits.** Both are stored, are checked before the hash, and survive a restart. A refused attempt writes nothing.

- Per address, from `cf-connecting-ip` only. `x-forwarded-for` is ignored. A local runtime must not trust either header.
- Over the whole installation, so many addresses together are limited too. **An attacker can use this one up and keep the owner's password from working.** A passkey still gets in, which the test checks, and recovery codes must stay outside it as well.
- One password is checked at a time. Others get 429 and `Retry-After: 1` instead of a place in a queue. The body is read first, so a slow sender holds nothing.

**Not covered:** bookmark restore on Cloudflare, the limits' real values, rate limits on the installer's proof, wrong-order restores between the two objects, closing the agent's sockets from the sign-in object, and the local runtime.

## Local passkey-only enrollment and recovery

The last safety test uses a separate workerd object with Better Auth and simulated credentials. The installer supplies a private link with a one-use fragment and provisions only its digest and expiry. A simulated browser removes the fragment before exchanging the ticket for a short-lived setup cookie. The test covers expiry and replay. Actual delivery to a browser, replacement of a lost installer ticket, device storage and real hardware remain open.

The lab keeps one active passkey. Better Auth verifies a new credential before the object commits its ID. The object discards incomplete credentials on restart. A fresh assertion can issue ten offline codes even after a response is lost. Recovery replaces the passkey and invalidates the entire code set, sessions and challenges in one SQLite transaction. The test also stops the object on both sides of commit. Two first claims, and two uses of one recovery code, are also held until both passkeys are verified, with the lab's single-operation guard off: one wins and the other gets 403, because what is stored is checked again after the verification. The setup cookie has five minutes of its own from the exchange, whatever was left of the ticket. Lab fault headers, the simulated clock and the single-operation guard belong only in this isolated test. Production needs throttling, multiple-device policy and cross-object socket revocation.

## Remaining decisions

- **Installer and recovery.** Test actual private link delivery, replacement after an interrupted exchange, multiple passkeys, recovery throttling and cross-object socket revocation. The passkey-only experiment is independent of password reset.
- **Storage.** The DO adapter disables Drizzle transactions because asynchronous operations do not fit the synchronous SQL transaction in this harness. No claim of crash atomicity, schema upgrades, Pi transaction isolation or backup safety follows. Keep sessions, verification records, installer material and signing keys out of exports. Validate reset and challenge consumption under concurrency on the DO before selecting the adapter.
- **Desktop.** The bundled client is a tiny React fixture. It starts with a supplied cookie in a same-origin browser. No Tauri shell, WebView2, WKWebView, WebKitGTK, native credential store or packaged MiPi client ran. Rust and Cargo were unavailable. The origin denials show why direct desktop requests cannot use this policy. Test a narrowly scoped native transport with an installation-specific session held in OS storage and system-browser enrollment bound to that installation. Compare with isolated webview sessions on each OS. Test profile switching, wrong-process port reuse, Access redirects, locked storage, restarts and revocation. Never rely on localhost port numbers to partition cookies.
- **Account and Vault.** Keep one owner per installation. An Access decision must supplement the installation session. Validate the existing Access gate and service paths separately. Test passkey-only first setup, physical authenticators, lost-device removal, expiry, remote logout and socket close races. Keep the account secret, Vault master password, wrapped keys, relay signing and computer enrollment independent. Sign-in and recovery must grant no implicit Vault unlock.
