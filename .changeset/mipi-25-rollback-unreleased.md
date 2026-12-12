---
---

MIPI-25 follow-up: a rollback now counts `main`'s unreleased one-way changesets, and `pnpm check` refuses a one-way warning that isn't the exact marker.

**Added**

- `scripts/check-changesets.ts`, part of `pnpm check`: fails when a changeset writes its one-way warning some other way than the exact bold "One-way:" marker (such as "One-way (staging):" in bold), which the release notes and the rollback check would miss. Prose such as "Not one-way." passes.
- `deploy.ts check-rollback --include-unreleased`: when the deployed version is `main`'s `package.json` version, the one-way changesets waiting in `.changeset/` count as crossed too, listed by file name.

**Changed**

- `rollback.yml` passes `--include-unreleased` on both lanes. Staging runs `main`, and a production deploy by hand can too, so before this a rollback from `main`'s version to that version's own tag (or older) crossed unreleased one-way changes without a word. A lane still on the clean release tag now gets a needless refusal, and `--force` is the way past it.
- `docs/deployment.md`: says what the rollback check counts.

**Fixed**

- Once a release consumes the pending changesets, the rollback check still considers the first release after the reported version. This protects a lane that ran a migration before the version bump.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Nothing that runs in the Worker changes. Not one-way.
