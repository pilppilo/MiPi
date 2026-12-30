# MiPi Bench: what to reuse from Pi (MIPI-273)

Investigated 30 Dec 2026. MiPi `main` @ `629c849`, Pi Durable 1.12.0. Upstream `earendil-works/pi` @ `6549fef836a13f6e9e8a073761c809616e5dd19a`. Research only: nothing in the repo changed.

## Decision

**Build a small runner of our own in `bench/`, and adapt one upstream file: Roam's paired verdict, with its tests.** Everything else upstream is either tied to Roam or solves a different problem. No new dependency is needed.

1. **Measure from outside the Worker.** Wrangler's `createTestHarness` (already installed) runs MiPi's real build in workerd, and every outbound request lands in a mock in the Node process. This worked with no change to MiPi.
2. **Adapt `verdict.ts`** (230 lines, plus 371 of tests) for pairing rounds and spotting missing, new or incomplete metrics.
3. **Replace its decision rule.** Roam calls a regression when 4 of 5 rounds are worse past the threshold. With no real difference, 4 of 5 rounds are worse by chance 19% of the time; only the threshold and reruns guard against that. MIPI-263 asks for uncertainty and for withheld decisions, so use an interval over at least 6 pairs.
4. **Check answers before speed.** A missing or wrong answer looked "unchanged" on time alone.
5. **Leave the asking, plans and proactive evals where they are.** They grade behavior on live models. The bench measures speed on a fixed mock.

## Proof

MiPi's production build ran in workerd. A purpose bot, Garden, got messages over the real web socket. Each round starts a fresh Node process and a fresh workerd per arm, records the first turn apart, drops 5 warmup turns, then measures 20. There are 6 rounds, alternating AB and BA. Both arms are separate, byte-identical builds; the fault is injected in the mock.

| Control | Paired change in a warm turn (96.9% interval) | Outcome |
| --- | --- | --- |
| Identical, run 1 | -0.5 ms [-4.1, 0.0] | no regression |
| Identical, run 2 | -0.5 ms [-1.2, 2.5] | no regression |
| Identical, run 3 | +1.0 ms [-0.4, 5.5] | **withheld**: crosses the 5 ms tolerance |
| Mock waits 50 ms | +53.6 ms [49.7, 58.4] | **regressed** |
| Mock waits 8 ms | +10.2 ms [7.7, 13.9] | **regressed** |
| One extra model request | +23.3 ms [19.3, 27.1], requests 1 → 2 | **invalid**: tool counts differ |
| Missing answer | +1.2 ms [-0.6, 6.8] | **invalid** |
| Wrong answer | +0.2 ms [-0.8, 2.6] | **invalid** |

Median warm turn per round, in ms (base / head):

| Round | 1 AB | 2 BA | 3 AB | 4 BA | 5 AB | 6 BA |
| --- | --- | --- | --- | --- | --- | --- |
| Identical, run 1 | 22.8 / 22.3 | 28.0 / 23.8 | 25.0 / 25.0 | 27.0 / 25.0 | 25.1 / 24.6 | 24.5 / 24.0 |
| 50 ms wait | 22.8 / 78.8 | 25.9 / 78.8 | 27.9 / 79.8 | 27.6 / 82.0 | 28.8 / 78.5 | 24.9 / 83.3 |

**Noise floor here:** treat warm-turn changes under about 5 ms as unknown. Counting early runs whose files I didn't keep, I compared identical builds 11 times: 8 "no regression", 3 "withheld", and never faster or slower on a deciding metric. If 3 in 11 is too often, set 9 or more rounds in advance; from 9 the interval drops the most extreme pair at each end.

**Roam's own runner also works on MiPi's turn.** Unmodified, on Node 22 and Linux, it called the same code unchanged (+3.3%, exit 0) and the 50 ms wait regressed (+219.8%, 10 of 10 rounds, exit 1). So the runtime isn't the obstacle; its ties to Roam are.

**One warning about its rule on single samples.** In the missing-answer run, connecting to the first snapshot was the same in both arms, yet Roam's rule said "regressed". The interval was [-15.5, 50.6] ms. Roam itself never lets such cold numbers decide, and neither should we.

Environment: Linux 6.18 (Ubuntu 24.04), 2 cores of a Xeon at 2.10 GHz, 8 GB, Node 22.24.0, pnpm 11.15.1, wrangler 4.171.0, workerd 1.20261201.1.

## Where Roam's runner stops

| Boundary | What happened |
| --- | --- |
| Copied into MiPi's `bench/` | `ERR_MODULE_NOT_FOUND` for `src/local-socket.ts`: `result.ts` imports `memory.ts`, which imports Roam's server |
| With that import stubbed | Fails on the missing `package-lock.json`. It builds with `npm ci` and expects `apps/roam`; MiPi uses pnpm |
| MiPi's lint | Refuses `checkout.ts`, which imports `@earendil-works/chord` directly |
| Windows | Process groups by negative pid, and `/proc`, are POSIX or Linux only. Read in the code, **not run** |
| Node 22 | The product code works. 3 tests in `process` and 4 in `compare` fail because their helper calls `getTestContext`, which Node 22 lacks. All pass on Node 26.15.1 |

## Reuse matrix

License: every candidate falls under the repository's MIT license (© 2026 Earendil Inc.). None of the inspected files has a header or notice of its own. Windows and macOS were not run for any row.

| Upstream | Decision | Node 22 on Linux | Ties and cost |
| --- | --- | --- | --- |
| Roam `compare/verdict.ts` + `test/verdict.test.ts` | **Adapt** | 15 of 15 tests pass, also when copied | Pure. Needs 62 lines of types and `summary`. Low |
| Roam `support/result.ts` | **Adapt** the types and `summary`; reference the reader's checks | 14 of 14 pass in place | The recorder imports Roam's server. Low once cut |
| Roam `compare/report.ts` | Reference: exit codes 0, 1 and 2, table layout | 8 of 8 pass | Pure, but tied to Roam's verdict names |
| Roam `compare/compare.ts` | Reference: alternating sides, one process per run, kept JSON | Works on MiPi's turn | `/proc`, Roam's layout. High |
| Roam `compare/process.ts` | Reference: stopping leftover processes | Works; see tests above | POSIX process groups |
| Roam `compare/checkout.ts` | Reference: base in its own worktree, refuse a changed one | 16 of 16 pass | npm, `apps/roam`, Chord. High |
| Roam `support/memory.ts` | Skip | Not run alone | Linux `/proc`, Roam's plugin. Measures Node, not Workers |
| Roam's product benches and `plugins/` | Skip | Not run | Roam internals throughout |
| Durable storage scenarios (`@earendil-works/pi-durable/testing`) | **Reuse as published**, later, for MIPI-267 | All 15 gave the right result **in workerd** | Public export, already installed. Import through `src/agent/pi/` or `test/` |
| Durable `test/storage.bench.ts` | Reference | Runs | Uses Node SQLite, so its times say nothing about the Worker |
| Durable's other bench scripts (10) | Reference: count commits, check that cost grows evenly | 3 tried; run only with pi-ai's built files added | Private `src/` imports; the source build needs model data from the network |
| Durable `test-workers/` | Reference | Not run | MiPi's `vitest.config.ts` already uses the same plugin |
| Pi evals `src/report.ts`, `plan.ts` | Reference: plan every run first, block incomplete pairs, missing is not zero | 31 tests pass; 2 of 6 files don't load without that model data | `vitest-evals`, fixed `with_docs` names |
| Pi evals `cli.ts`, `docker.ts`, `harness.ts`, `evals/`, `lab/` | Skip | Not run: needs Docker, a login and live calls | Tests the coding agent, whose tools MiPi doesn't allow |

Roam's verdict has been in its current place only since 21 Dec 2026. Copy a pinned version and review it on purpose; don't follow it.

## How this maps to what MiPi has

| MiPi today | Question it answers | What to do |
| --- | --- | --- |
| Vitest in workerd | Is it correct? | Keep. Never assert a time there |
| `eval:asking`, `eval:plans` | Does the bot ask, plan and stop well, on live models? | Keep apart. Later: a provider error counts as "not passed" in the total today; borrow Pi's blocked runs so the two differ |
| `eval:proactive` | Does it report or stay quiet correctly, live? | Keep apart. Its printed milliseconds are provider time, not a benchmark |
| Nothing | Did this change make MiPi slower, bigger or chattier? | `bench/` |

## Smallest architecture

```
bench/
  cli.ts        doctor | quick | compare | verify
  run.ts        rounds, order, validity, report
  sample.ts     one arm, one round, its own process
  session.ts    createTestHarness, mock provider, web socket
  verdict.ts    adapted from Roam, with the interval rule
  UPSTREAM.md   what was borrowed
  test/         verdict and interval tests, run by pnpm test:node
```

The lab does this in about 350 lines plus the adapted file. It uses Node's built-ins and the installed wrangler, and nothing under `src/` imports it.

### CLI

One script: `"bench": "node bench/cli.ts"`.

| Command | Does | Exit |
| --- | --- | --- |
| `pnpm bench doctor` | Checks Node, pnpm, workerd, a clean checkout, no real key set, and machine load | 0 or 1 |
| `pnpm bench quick` | 2 rounds against `main`. Always labeled diagnostic, never a verdict | 0, or 1 if invalid |
| `pnpm bench compare --base <ref> [--head <ref>] [--rounds 6] [--out <file>]` | Builds both refs first, then measures | 0 no regression, 1 regressed or invalid, 2 withheld |
| `pnpm bench verify` | Identical builds, 50 ms wait, extra request, missing answer, wrong answer | 0 when every control behaves |

### Result file (`mipi-bench/1`)

```json
{
  "schema": "mipi-bench/1",
  "runId": "uuid", "kind": "compare", "startedAt": "ISO", "finishedAt": "ISO", "command": [],
  "protocol": { "rounds": 6, "order": "AB, BA alternating", "warmupTurns": 5, "measuredTurns": 20, "fixture": "garden-1", "seed": 1 },
  "harness": { "commit": "sha", "dirty": false },
  "environment": { "node": "", "platform": "", "cpu": "", "cores": 0, "memoryBytes": 0, "wrangler": "", "workerd": "", "network": "mocked" },
  "arms": { "base": { "commit": "sha", "piDurable": "", "build": { "sha256": "", "rawBytes": 0, "gzipBytes": 0 } }, "head": {} },
  "outcome": "no regression | regressed | withheld | invalid",
  "invalid": ["reason"],
  "unavailable": ["CPU time"],
  "metrics": [{
    "name": "warm turn: send to stored answer", "unit": "ms", "decides": true, "tolerance": 5,
    "base": { "n": 120, "median": 0, "min": 0, "max": 0, "p95": 0 }, "head": {},
    "paired": { "pairs": 6, "median": 0, "low": 0, "high": 0, "confidence": 0.96875 },
    "verdict": "unchanged"
  }],
  "samples": [{ "round": 1, "arm": "base", "position": 0, "load": 0, "status": "ran", "cold": {}, "warmup": [], "turns": [] }]
}
```

Failed and slow samples stay in the file. A counter nobody read is listed in `unavailable`, never written as zero. The lab's files lack `runId`, `seed`, `harness` and the per-arm commit.

## Upstream ledger template (`bench/UPSTREAM.md`)

| Field | First entry |
| --- | --- |
| Local file | `bench/verdict.ts`, `bench/test/verdict.test.ts` |
| Upstream path | `apps/roam/bench/compare/verdict.ts`, `test/verdict.test.ts`, types from `support/result.ts` |
| SHA | `6549fef836a13f6e9e8a073761c809616e5dd19a` (`verdict.ts` last changed in `a5c722693`) |
| License | MIT © 2026 Earendil Inc. Add `LICENSES/pi.txt` and a first line in each file, as `titles.ts` does |
| Changes | Import path; the recorder removed; the 4-of-5 rule replaced by the interval |
| Why | Pairing and incomplete-metric handling, with tests, in one pure file |
| Update policy | Never automatic. Take a change only if it fixes a bug we have |
| Next review | The next `pnpm upgrade:pi`, or 31 Mar 2027 |

**On each Pi upgrade:**

1. Run `pnpm bench verify`. If a control fails, fix the bench before reading any number.
2. Run `pnpm bench compare` with the version before as the base.
3. Look at upstream's diff for the ledger's paths since its SHA.
4. Check that `@earendil-works/pi-durable/testing` still exports the storage scenarios, once MIPI-267 uses them.
5. Check that the web socket still marks the end of a turn the way `session.ts` reads it.

## What changes for 01 (MIPI-263)

1. **Start from the lab**, not from an upstream port.
2. **Make the mock stream slowly to measure the first token.** When it answers in one burst, the first text and the finished answer arrive together. In one try with a 150 ms gap, text appeared about 100 ms after the provider got the request.
3. **Fix the tolerance before measuring.** 5 ms is provisional and fits this machine. Fewer than 6 pairs can't reach 95%, so they never decide.
4. **Don't time single storage operations inside workerd.** Its clock showed whole milliseconds, so most of the 15 scenarios read 0. Batch them or count rows. On Cloudflare the clock also stands still during CPU work ([docs](https://developers.cloudflare.com/workers/runtime-apis/performance/)).
5. **Build both refs from their own lockfiles, and run both with one harness.** The lab compared two builds of one commit. Comparing two refs, and a change of workerd between them, is untested.
6. **Report Worker size** as the build's gzipped JavaScript: 1,399,083 bytes at `629c849`. This is not Wrangler's own upload figure.
7. **Wire it into the checks:** a `tsconfig` for `bench/`, the lint rule on Pi imports, and its tests in `test:node`.
8. **Try it on `mdist`.** The lab signs in with `MIPI_ACCESS_SKIP` on localhost, which owner sign-in may change.

**Not measured:** CPU time, storage rows, memory, reconnects, idle time, real network, deployed Cloudflare, `mdist`, Windows and macOS. These numbers compare builds on one machine; they don't predict production latency.

## Handoff for a second operator

Linux, Node 22.19 or newer, pnpm 11, no secrets. The lab's source and every raw result are in `mipi-273-lab.zip`, which the owner has; **it still has to be attached to this issue**. Unpack it, rename the folder to `lab/`, and put it next to `pi` and `mipi`.

```sh
git clone https://github.com/earendil-works/pi && git -C pi checkout 6549fef836a13f6e9e8a073761c809616e5dd19a
git clone https://github.com/pilppilo/MiPi mipi && git -C mipi checkout 629c849270e67a4da5b181830c92ca61257dc87d
cd mipi && pnpm install --frozen-lockfile
pnpm build && cp -r dist ../build-a
pnpm build && cp -r dist ../build-b
cd ../lab
node vendor.ts ../pi
node --test vendor/verdict.test.ts interval.test.ts     # 19 pass
node verify.ts --mipi ../mipi --base ../build-a --head ../build-b --out results
```

`verify.ts` took 4 min 24 s here and must end with "Every control behaved." An identical pair may say "withheld" on a noisy machine; that is correct. I rebuilt the lab from the published source text alone and every control behaved again (50 ms wait: +53.9 ms [52.8, 59.7]). That was the same machine and the same builds, so **a second operator has not reproduced it yet**.

To repeat Roam's unmodified runner, run `npm ci --ignore-scripts` in `pi`, set `LAB_PI`, `LAB_MIPI` and `LAB_DIST` to absolute paths, then `sh roam.sh <lab>/roam-sides/base <lab>/roam-sides/delayed`.
