# MiPi Bench

Answers one question: did a change make MiPi slower, bigger or chattier? It runs two commits side by side on your machine, with a scripted model, no network and no key (MIPI-263).

It compares builds on one machine. It doesn't predict how fast MiPi is in production, and it doesn't grade answers: that is what `eval:asking`, `eval:plans` and `eval:proactive` do.

## Use it

Close other programs first. It is written for Linux, macOS and Windows. Timings have been [calibrated only on Linux](#not-covered).

```
pnpm install
pnpm bench doctor
pnpm bench verify
pnpm bench compare --base origin/main --head my-branch
```

| Command                | What it does                                                                                                                                                | Exit                                                |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `doctor`               | Checks Node, pnpm, git, tar, workerd, uncommitted changes and load                                                                                          | 0, or 1 for a problem                               |
| `verify`               | Runs every control, with nothing to choose, and measures this machine's noise floor. Do it once per machine, and after a Node, Wrangler or Pi upgrade       | 0 when every control behaved, else 1                |
| `quick`                | 6 rounds against `origin/main`. Diagnostic: numbers, never a verdict                                                                                        | 0, or 1 when invalid                                |
| `plugs --base <ref>`   | What both builds do with a plug when things go wrong: what they send, and whether a key leaks or a change goes out twice. Untimed. `--head`, `--out`        | 0, or 1 when a build breaks a rule                  |
| `upgrade --base <ref>` | Whether plugs survive an upgrade and a rollback, on one stored database. Untimed and unattended. `--head`, `--out`, and `--one-way` to leave out going back | 0, or 1 when a step fails                           |
| `compare --base <ref>` | 10 rounds and a verdict. `--head` (default `HEAD`), `--case`, `--rounds` (even, from 6), `--out`                                                            | 0 no regression, 1 regressed or invalid, 2 withheld |

Only commits are measured, never uncommitted changes. Run one bench at a time. Builds stay in `mipi-bench` in the system's temporary folder, from 50 MB to 0.6 GB a commit; delete it when you like.

Reports go to `.bench/results/` as JSON with every raw sample, and as Markdown to paste into a pull request or a Plane comment. A run that is stopped leaves its finished samples in a `.partial.jsonl` file. CI runs only `upgrade`, never a timing.

## What it says

- **no warm turn regression** (`no regression` in the JSON): every deciding time stayed within the tolerance, or got better. A shown metric that got worse is named beside it, so read those too.
- **regressed**: the whole interval of a deciding time is past the tolerance.
- **withheld**: the interval crosses the tolerance. It is not known, and that is an answer. Run it again on an idle machine, or choose more rounds before you start.
- **invalid**: a turn didn't do what its case says, so its speed means nothing. The report names the round, the turn and what was wrong.

Three times decide, all of warm turns: the median from question to stored answer, the mean of the 5 slowest of 20 (a median misses a change that slows fewer than half), and the median to the first model request. The rest, start times included, is shown and never decides. Each deciding time has its own interval of at least 95%; the three together are a little less certain.

## How it measures

1. Both commits are unpacked into the system's temporary folder, installed from their own lockfiles and built, before anything is timed. Your `dist/` and `.wrangler/` stay as they are.
2. Each round runs both arms, AB then BA in turn. Each run is a fresh Node process and a fresh workerd with MiPi's production build. Both arms run on the bench's own Wrangler and workerd; the report notes a commit that pins another workerd, because that part of its change isn't measured.
3. The owner makes a purpose bot, Garden, over the real web socket and asks it questions. The first turn is kept apart, 5 warmup turns are dropped, 20 warm turns are measured. Then come 5 turns with a 200 ms pause in the answer, to see its first text, and 20 session checks that don't wake the agent.
4. Times are taken outside the Worker, because a Worker's clock stands still during CPU work.
5. Every turn, warmup included, must have exactly its case's answer, number of model requests and tool calls, with no refused tool, approval card or other outbound request. Every model request must hold the system prompt and the whole chat so far. Both arms must ask the same model and offer the same tools in the same order. A tool described differently is noted.
6. Per round, the head's median less the base's gives one difference. The verdict reads an interval off those differences that covers their true median at least 95% of the time. It assumes only that the rounds are independent.

The cases are in `cases.ts`: `garden-plain` (one model request) and `garden-tool` (one read-only tool, two model requests). Four more have the bot read from a plug (MIPI-270): `plug-warm` (a kept session), `plug-key` (signed in with a Vault key), `plug-stale` (the server forgot the session, so every turn shakes hands again) and `plug-large` (about 1 MB of data beside the answer). Words come from a fixed seed. To add one, add its steps there; what a turn must look like follows from them.

**A change that adds, removes or renames a tool, or makes another model request, is invalid on purpose.** The two builds don't do the same work, so a faster or slower turn isn't a speed change. Worker size and request bytes are still in the report.

## Plugs

The plug's server is `plug-server.ts`, in the bench's own process: no network, so a time holds MiPi's work and not a round trip. Count the requests for that; each is one round trip to a real service.

- Every turn must send exactly its case's tool calls. A call that is extra, missing, repeated or in another turn makes the run invalid, and so does a request that isn't part of a handshake.
- Two clients may shake hands differently. That isn't an error: the report shows how many requests each arm sent. Within one arm every turn must send the same.
- The server objects to a missing key, session or protocol version, and to a listening stream (`GET`).
- The model's next request must hold what the plug answered in that turn.

`pnpm bench plugs` runs the cases where something goes wrong, on both builds: older and newest-protocol servers, long tool lists, forgotten sessions, calls at once, broken, missing and oversized answers, redirects, an echoed key and OAuth.

### Upgrade and rollback

`pnpm bench upgrade --base origin/main --head my-branch` puts base, head, base and head again on one stored database (MIPI-279). It takes about 20 seconds once both are built, and needs no key, network or person.

- After each swap, every plug is called before anything is refreshed or signed in to again. Either would hide a sign-in that didn't come along.
- It has public, Vault-key and OAuth plugs. On head it also signs in again, cancels a sign-in, and has the bot remove a plug and add it back in chat.
- Tokens are renewed in both ways: before a call when the time the service gave has run out, and after a 401 when the service ended one early. The first uses a 62-second token, so nobody waits an hour.
- A plug that speaks only MCP 2026-07-28 stops working on a base that can't speak it. That is reported, never failed; it must work again on head.
- Every key and token is searched for in what the model and the browser got, and in the report.

CI runs it on `main`, and on a pull request that changes the Worker or the bench (`plug-upgrade` in `check.yml`). A change whose changeset warns that it is one-way can't go back, so CI then passes `--one-way`.

It says nothing about real services, their sign-in pages, Cloudflare's network or Access.

On Linux, reports show workerd's CPU time too. It includes V8's own work on this machine, so it isn't Cloudflare's CPU time.

## Noise

A warm turn may differ by 5 ms without counting. That is provisional. `verify` compares identical builds and records how far apart they were in `.bench/noise.json`; when that is more than 5 ms, it becomes this machine's tolerance. Above 15 ms the machine is too noisy and `verify` fails; it also fails when the 50 ms wait isn't found at the new tolerance. It is fixed before a comparison, and another CPU, Node or workerd needs its own.

## Controls

`verify` must see all of these: three identical pairs (never faster, slower or invalid), a 50 ms wait (regressed, and shown as 45 to 75 ms), one more model request, a missing answer, the answer to the turn before, the right answer with a sentence added, and tool calls moved from one turn to the next (all invalid, for that reason).

## Not covered

- Cloudflare's CPU time, memory, storage rows, P99, reconnects and idle periods. Reports list them, never as zero.
- A raw TCP socket opened by the Worker: the mock sees only `fetch`.
- Deployed Cloudflare, real networks and live providers. Those need the owner's approval first.
- macOS has not been run.
- Windows runs, but no Windows machine is calibrated. On the one tried, `verify` caught all 9 controls in both runs and then failed the 15 ms limit: identical builds were up to 47 and 67 ms apart. That is the limit doing its job, so use such a machine to check that the bench works, and take timings on a quieter one. Windows reports no load, so `doctor` can't tell whether it is idle.

Code taken from Pi is in [UPSTREAM.md](UPSTREAM.md).
