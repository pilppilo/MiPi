---
---

MIPI-197: Faster checks on pull requests.

**Changed**

- `check.yml` runs its steps as jobs side by side, and splits the Vitest files over several runners. One failed job still fails the workflow and holds the staging deploy.
- The sandbox image is built and smoke-tested on every push to `main`, and on a pull request only when it changes one of the image's files (`scripts/sandbox-image-changed.ts`). When that can't be told, it is built.
- `pnpm test:node` runs the tests that need Node itself. `pnpm test` still runs everything.
- `AGENTS.md`: after a review, a small fix outside shared code needs `pnpm check` and the affected tests before a push; GitHub runs the full suite.
