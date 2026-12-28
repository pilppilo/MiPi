/**
 * Whether a pull request goes into the right branch (MDIST-30, docs/mdist.md). `main` is the owner's MiPi and takes MIPI
 * issues; `mdist` is MiPi Distribution and takes MDIST issues. Work never crosses over, except `main` being brought into
 * `mdist` by an upstream sync. A pull request that names no issue may go into either.
 *
 *   node scripts/pr-target.ts      (in GitHub Actions, on a checkout with every branch's history)
 *
 * It asks Plane nothing. Runs without `pnpm install`: Node's own modules only.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { references } from "./plane-references.ts";

/** The one MDIST pull request that goes into `main`: it sets up these rules. */
export const BOOTSTRAP_BRANCH = "mdist-30-isolate-mdist";
/** A branch that brings `main` into `mdist` once conflicts are resolved on it. `main` itself may be the head too. */
const SYNC_BRANCH = /^mdist-sync-/;

export interface PullRequest {
  readonly title: string;
  readonly body: string | null;
  readonly head: string;
  readonly base: string;
  /** The head branch is in this repository, not in a fork, whose branches can have any name. */
  readonly sameRepository: boolean;
}

type Line = "main" | "mdist";

/** The line a target branch belongs to. A pull request may also go into a feature branch of its line. */
export function lineOf(base: string): Line {
  return base === "mdist" || base.startsWith("mdist-") ? "mdist" : "main";
}

/** What is wrong with the pull request's target, or undefined. `crossed` counts what `crossedCommits` found. */
export function targetProblem(pr: PullRequest, crossed: number): string | undefined {
  const named = (prefix: string) => references(prefix, pr.title, pr.head, pr.body ?? "");
  const line = lineOf(pr.base);
  switch (line) {
    case "main": {
      // Not with commits from mdist: a later branch of the same name must not bring distribution work in.
      const bootstrap =
        pr.sameRepository && pr.base === "main" && pr.head === BOOTSTRAP_BRANCH && crossed === 0;
      if (bootstrap) return undefined;
      if (pr.sameRepository && pr.head === "mdist") return "mdist never goes back into main.";
      const issues = named("MDIST");
      if (issues.length > 0) {
        return `It names ${issues.join(", ")} in its title, branch or a "Fixes" line. MDIST work goes into mdist.`;
      }
      if (crossed > 0) {
        return `It carries ${crossed} commit(s) from mdist. Start the branch from main.`;
      }
      return undefined;
    }
    case "mdist": {
      const sync =
        pr.sameRepository &&
        pr.base === "mdist" &&
        (pr.head === "main" || SYNC_BRANCH.test(pr.head));
      if (sync) {
        // It lists the MIPI issues it brings along. Only a branch that does bring main gets the exemption.
        return crossed > 0
          ? undefined
          : "It is named as an upstream sync, but brings no commit from main that mdist lacks.";
      }
      const issues = named("MIPI");
      if (issues.length > 0) {
        return `It names ${issues.join(", ")} in its title, branch or a "Fixes" line. MIPI work goes into main.`;
      }
      if (crossed > 0) {
        return `It carries ${crossed} commit(s) from main that mdist doesn't have. Start the branch from mdist, or bring main in with an upstream sync.`;
      }
      return undefined;
    }
    default: {
      const _: never = line;
      return _;
    }
  }
}

/** How many commits `head` would bring into its line's branch that come from the other line's branch. */
export function crossedCommits(cwd: string, head: string, line: Line): number {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const ref = (name: Line) => `refs/remotes/origin/${name}`;
  const other = ref(line === "main" ? "mdist" : "main");
  // Before mdist is created there is only one line, so nothing crosses over. A missing main is a broken checkout, and
  // fails below.
  if (git("for-each-ref", "--format=%(refname)", ref("mdist")).trim() === "") return 0;
  const missing = (from: string) =>
    git("rev-list", from, `^${ref(line)}`)
      .split("\n")
      .filter((sha) => sha !== "");
  const theirs = new Set(missing(other));
  return missing(head).filter((sha) => theirs.has(sha)).length;
}

interface PullRequestEvent {
  readonly repository: { readonly full_name: string };
  readonly pull_request: {
    readonly title: string;
    readonly body: string | null;
    readonly head: {
      readonly ref: string;
      readonly sha: string;
      readonly repo: { readonly full_name: string } | null;
    };
    readonly base: { readonly ref: string };
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) throw new Error("GITHUB_EVENT_PATH is not set: this runs in GitHub Actions");
  const event = JSON.parse(readFileSync(path, "utf8")) as PullRequestEvent;
  const { title, body, head, base } = event.pull_request;
  const problem = targetProblem(
    {
      title,
      body,
      head: head.ref,
      base: base.ref,
      sameRepository: head.repo?.full_name === event.repository.full_name,
    },
    crossedCommits(process.cwd(), head.sha, lineOf(base.ref)),
  );
  if (problem !== undefined) {
    console.error(`::error::Wrong target branch (${base.ref}). ${problem} See docs/mdist.md.`);
    process.exit(1);
  }
  console.log(`${head.ref} may go into ${base.ref}.`);
}
