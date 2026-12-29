# MDIST-34 · Better Auth compatibility experiment

**Keep Better Auth on the shortlist. Hold MDIST-8 until deployed cost, native transport and recovery are proven.** The supported pieces fit together locally. A production installer and account lifecycle would still need substantial MiPi policy. This proof adds no route, table, class, binding or dependency to the application.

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

A single warm password sign-in on a busy Windows host took 262 ms wall time and 125 ms process CPU in Node. The local workerd request took 367 ms wall time in that run. These samples include the handler and storage. The parent Node CPU counter cannot measure workerd. The minified standalone server bundle was about 974 kB before compression. This excludes MiPi, the test client and any production integration. The browser-targeted bundle imports `node:async_hooks` and `node:crypto`. The installed password utility uses scrypt with N = 16384, r = 16, p = 1 and a 64-byte output. The Node export uses native scrypt and the browser export uses the JS implementation. No password parameters were reduced.

[Workers Free](https://developers.cloudflare.com/workers/platform/limits/) lists 10 ms CPU per invocation. [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/) list 30 seconds of CPU by default per request. Measure them separately. The [Node compatibility documentation](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) describes default enablement at the checkout's compatibility date. The imports still matter for runtimes without those APIs.

A local pass cannot establish deployed Free compatibility. [Distribution rules](../../docs/mdist.md) prohibit deployment from this branch. On a separately authorized disposable Free installation, keep the outer Worker thin and run authentication in the object. Record cold and warm CPU, wall time, peak memory, SQLite reads and writes, throttling and errors separately for claim, valid and invalid passwords, passkeys, session lookup and recovery. Exercise bursts and check whether model turns, alarms and sockets are delayed. Leave password authentication unapproved until that evidence exists.

## Remaining decisions

- **Installer and recovery.** The SQLite reservation is synchronous and precedes the first await. An interrupted or malformed first claim can strand the reservation. Design an authenticated installer handoff, expiry, retry and repair path before exposing setup. The callback demonstrates token consumption only. Prove offline recovery code issuance, confidential storage, race safety, loss handling and revocation across devices and sockets. Password reset was tested before passkey enrollment and does not demonstrate invalidation of lost passkeys. Require a decision on revoking or re-enrolling every passkey after recovery. Exercise rate limits across restart.
- **Storage.** The DO adapter disables Drizzle transactions because asynchronous operations do not fit the synchronous SQL transaction in this harness. No claim of crash atomicity, schema upgrades, Pi transaction isolation or backup safety follows. Keep sessions, verification records, installer material and signing keys out of exports. Validate reset and challenge consumption under concurrency on the DO before selecting the adapter.
- **Desktop.** The bundled client is a tiny React fixture. It starts with a supplied cookie in a same-origin browser. No Tauri shell, WebView2, WKWebView, WebKitGTK, native credential store or packaged MiPi client ran. Rust and Cargo were unavailable. The origin denials show why direct desktop requests cannot use this policy. Test a narrowly scoped native transport with an installation-specific session held in OS storage and system-browser enrollment bound to that installation. Compare with isolated webview sessions on each OS. Test profile switching, wrong-process port reuse, Access redirects, locked storage, restarts and revocation. Never rely on localhost port numbers to partition cookies.
- **Account and Vault.** Keep one owner per installation. An Access decision must supplement the installation session. Validate the existing Access gate and service paths separately. Test passkey-only first setup, physical authenticators, lost-device removal, expiry, remote logout and socket close races. Keep the account secret, Vault master password, wrapped keys, relay signing and computer enrollment independent. Sign-in and recovery must grant no implicit Vault unlock.
