# main and mdist

MiPi has two lasting branches (MDIST-30).

| Branch  | What it is                                                                                    | Plane project | Deploys                                       |
| ------- | --------------------------------------------------------------------------------------------- | ------------- | --------------------------------------------- |
| `main`  | The owner's own MiPi, and the only source for staging, production and releases                | MIPI          | Staging after each merge, production by hand  |
| `mdist` | MiPi Distribution: getting MiPi to other people. It takes `main`'s changes, never the reverse | MDIST         | Nothing. Local tests and GitHub's checks only |

## Where a pull request goes

- A MIPI issue starts from `main` and goes into `main`. An MDIST issue starts from `mdist` and goes into `mdist`. A stacked pull request goes into a feature branch of the same line.
- A pull request that names no issue, such as a dependency update, may go into either, from a branch of that line.
- One issue per branch, and `pnpm check` and `pnpm test` pass on both.
- On a pull request into `mdist`, don't write a MIPI key in the title, the branch name or a closing line ("Fixes MIPI-94"). Mention it in plain text if you need to.

The `pr-target` check (`scripts/pr-target.ts`) enforces this, and asks Plane nothing. It also fails a branch that carries commits from the other line, whatever it is called. It runs again when the title, description or target branch changes. The only MDIST pull request that went into `main` is MDIST-30's own, from the branch `mdist-30-isolate-mdist`.

## Plane

The [Plane sync](plane-sync.md) follows only pull requests into `main`, so nothing on `mdist` changes an issue. For MDIST, do it by hand: In Progress when you start, link the pull request, report the tests, In Review when it is ready. Only the owner sets Done, after accepting the result. A merge doesn't complete an issue.

## Changesets and versions

`main` owns version stamps and release history. A pull request into `mdist` adds no changeset until MDIST-12 decides how distribution is versioned. Write migrations and one-way changes in its description instead.

## Bring main into mdist (upstream sync)

1. Branch from `mdist` as `mdist-sync-<date>` and merge `main` into it. Resolve conflicts there, never on `main`. Without conflicts, a pull request straight from `main` works too.
2. Keep the distribution scripts and dependencies, and run `pnpm install` to reconcile the lockfile.
3. Review what touches stored data: Durable Object classes and storage, migrations, the startup guard and `test/fixtures/db/`.
4. Run `pnpm check` and the full `pnpm test`, which restores every fixture.
5. Open the pull request into `mdist`. It may name MIPI issues; `pr-target` allows that only for `main` or a `mdist-sync-` branch that does bring commits from `main`.
6. Merge it with **Create a merge commit**, never squash or rebase: with those, git doesn't know that `mdist` has `main`'s commits, and the next sync conflicts again.

## Workflows

Every workflow that can be started by hand runs `main-only.yml` first and stops when it was started from another branch or a tag. That guards against mistakes. A branch can change its own copy of a workflow, so the barrier for secrets is the GitHub Environments: `staging` and `production` accept only `main`. A repository secret has no such rule: any branch's workflow can read it. Keep deploy credentials out of there ([deployment](deployment.md#lanes-deploys-and-rollback)).
