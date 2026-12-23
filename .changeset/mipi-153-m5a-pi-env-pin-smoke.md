---
"mipi": patch
---

MIPI-153: lockstep `pi-env` pin, offline drift check, mismatch warnings, real-daemon protocol smoke test, and ledger `L25` update (Milestone 5a).

**Added**

- Offline drift check `node scripts/check-pi-env.ts` in `pnpm check` asserting `PI_ENV_VERSION` matches `@earendil-works/pi-durable` and `PI_ENV_INTEGRITY` is a canonical 64-byte base64 SHA-512 digest (zero network calls).
- Real-daemon protocol smoke test `test/pi-env-protocol-smoke.mjs`, wired into `.github/workflows/check.yml` (`ubuntu-latest`) and `.github/workflows/canary.yml`, verifying the pinned `pi-env` archive SHA-512, OAuth enrollment, exact `HOST_PING` idle-ping bytes, channel sync, `hello`, `browseFolders`, `PiEnvExecutionEnv` file ops/refusals, `exec`, and `FRAME.cancel` killing a running child while the channel stays open.
- `"smoke"` stage in `scripts/canary-report.ts` so real-daemon canary failures are reported like `upgrade`, `check`, and `test`.

**Changed**

- `scripts/upgrade-pi.ts` (`pnpm upgrade:pi`) now fetches `@earendil-works/pi-env@<target>` `dist.integrity` from npm, verifies the `sha512-` prefix and canonical 64-byte base64 digest, and rewrites `src/extensions/optional/computers/install.ts` in lockstep with `package.json` and `pnpm-workspace.yaml`.
- Settings → Computers highlights `hello.version !== hello.expectedVersion` on **Check** with `detailTone: "waiting"` and points the owner to rerun the install command.
- `pnpm computers check` keeps JSON on `stdout` and prints a version-mismatch warning to `stderr`.

**Pi Durable**

- No version change (`1.10.0`).
- Ledger: `L25` updated with upstream links [#13110](https://github.com/earendil-works/pi/pull/13110) and [#13170](https://github.com/earendil-works/pi/pull/13170) for the `pi-env` 1.10.0 Windows Git Bash child-tree cancellation issue and updated Milestone 5 lockstep/CI notes.

**Migration**

- Additive tooling, UI warning, and CI checks only; no stored data changes. Not one-way.
