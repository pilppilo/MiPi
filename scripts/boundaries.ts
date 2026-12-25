/**
 * The extension boundary (COD-208): no extension imports another. The tier rules (core imports no extension, an
 * extension imports no door) are oxlint overrides in `.oxlintrc.json`; this covers what a static pattern can't: one
 * extension's folder reaching into a sibling's, for every extension, including ones added later.
 *
 * An extension is a folder under `src/extensions/builtin/` or `src/extensions/optional/`. Its files may import core,
 * `src/lib/` and their own folder, never another extension's folder or the lists beside them (`src/extensions/*.ts`).
 */
import { relative, sep } from "node:path";
import type { FileFacts, ImportRef } from "./ts-facts.ts";

export type { SourceFile } from "./ts-facts.ts";

export type BoundaryProblem = {
  readonly file: string;
  /** The line it is on, when one line holds it. */
  readonly line?: number;
  readonly specifier: string;
  readonly reason: string;
};

/** Every file's facts, read by `extract` (`scripts/ts-extract.ts`): the one import graph every check shares. */
export type Facts = Iterable<FileFacts>;

const TIERS = ["src/extensions/builtin/", "src/extensions/optional/"];

/** `src/extensions/builtin/memory` for a path inside that extension, or the folder itself; otherwise undefined. */
export function extensionOf(path: string): string | undefined {
  for (const tier of TIERS) {
    if (!path.startsWith(tier)) continue;
    const name = path.slice(tier.length).split("/")[0];
    return name === undefined || name.length === 0 ? undefined : `${tier}${name}`;
  }
  return undefined;
}

/** A relative import's resolved repo path; undefined for a package. */
const targetPath = (ref: ImportRef): string | undefined =>
  ref.target.kind === "package" ? undefined : ref.target.path;

const toPosix = (path: string): string => path.split(sep).join("/");

/** The problems in `files`: imports from one extension into another, or into the extension lists. */
export function boundaryProblems(files: Facts): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    const own = extensionOf(file.path);
    if (own === undefined) continue;
    for (const ref of file.imports) {
      const target = targetPath(ref);
      if (target === undefined) continue;
      const { specifier, line } = ref;
      const other = extensionOf(target);
      if (other !== undefined && other !== own) {
        problems.push({
          file: file.path,
          line,
          specifier,
          reason: `${own} imports ${other}: an extension never imports another (go through a core connector)`,
        });
      } else if (
        other === undefined &&
        target.startsWith("src/extensions/") &&
        !toPosix(relative("src/extensions", target)).includes("/")
      ) {
        problems.push({
          file: file.path,
          line,
          specifier,
          reason: `${own} imports ${target}: the extension lists sit above the extensions, not under them`,
        });
      }
    }
  }
  return problems;
}

const SESSION_CORE = "src/client/session/";
/** Packages that need a DOM or are a view framework: the host's side, never the session core's. */
const HOST_PACKAGES = ["react", "react-dom", "partysocket"];

/**
 * The web session core (COD-245): `src/client/session/` is plain TypeScript a native shell could run. Its files never
 * import React, ReactDOM or PartySocket, nor any of `src/client/` outside `session/` (the views, `platform/`): the host
 * hands it a `Transport` and a `Platform` instead. Type-only imports count too. Its no-DOM build
 * (`tsconfig.session.json`) and lint (`no-restricted-globals`) cover the globals.
 */
export function sessionCoreProblems(files: Facts): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    if (!file.path.startsWith(SESSION_CORE)) continue;
    for (const ref of file.imports) {
      const { specifier, line } = ref;
      if (ref.target.kind === "package") {
        const name = ref.target.name;
        if (HOST_PACKAGES.includes(name)) {
          problems.push({
            file: file.path,
            line,
            specifier,
            reason: `the session core never imports ${name}: the host adapts it (src/client/usePiSession.ts, src/client/platform/)`,
          });
        }
        continue;
      }
      const target = ref.target.path;
      if (target.startsWith("src/client/") && !target.startsWith(SESSION_CORE)) {
        problems.push({
          file: file.path,
          line,
          specifier,
          reason: `the session core imports ${target}: it never reaches the rest of src/client/ (take a Platform or Transport instead)`,
        });
      }
    }
  }
  return problems;
}

/**
 * Scripts that a workflow runs with Node alone, without `pnpm install` (`heartbeat.yml`), must load only Node's own
 * modules and other files under `scripts/`: one value import from `src/` reaches `@earendil-works/*`, and the script
 * dies before its first line. Walks the runtime imports from `entries`: every import but those Node's type stripping
 * removes (`import type …`, `export type …`, `import("…").Type`); an inline `{ type X }` and a dynamic `import()` load.
 */
export function standaloneProblems(
  entries: readonly string[],
  files: ReadonlyMap<string, FileFacts>,
): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const facts = files.get(file);
    if (facts === undefined) {
      problems.push({ file, specifier: file, reason: "the file can't be read" });
      continue;
    }
    for (const ref of facts.imports) {
      if (ref.typeOnly) continue;
      const { specifier, line } = ref;
      if (ref.target.kind === "package") {
        if (ref.target.name.startsWith("node:")) continue;
        problems.push({
          file,
          line,
          specifier,
          reason: "a script run without pnpm install can load no package (use node: modules)",
        });
        continue;
      }
      const target = ref.target.path;
      if (!target.startsWith("scripts/")) {
        problems.push({
          file,
          line,
          specifier,
          reason: `a script run without pnpm install can load nothing outside scripts/ (${target}); import types only`,
        });
        continue;
      }
      queue.push(target);
    }
  }
  return problems;
}

/** Folders whose code runs in the Worker or the Durable Object (`src/lib/` too), where `fetch` refuses `redirect: "error"` (MIPI-92). */
export const WORKER_SOURCE_DIRS = [
  "src/agent/",
  "src/doors/",
  "src/extensions/",
  "src/lib/",
  "src/worker/",
];

/**
 * Worker-side files that ask fetch for `redirect: "error"`: Cloudflare Workers reject it at runtime, so a keyed request
 * must use `fetchNoRedirect` (`src/lib/fetch-no-redirect.ts`). `src/client/` runs in the browser, where it is valid.
 */
export function redirectErrorProblems(files: Facts): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    if (!WORKER_SOURCE_DIRS.some((dir) => file.path.startsWith(dir))) continue;
    for (const line of file.redirectError) {
      problems.push({
        file: file.path,
        line,
        specifier: 'redirect: "error"',
        reason: "Workers refuse it; use fetchNoRedirect from src/lib/fetch-no-redirect.ts",
      });
    }
  }
  return problems;
}

/**
 * The extensions whose own cards stay (MIPI-198): the Vault's secrets and logins, the owner's computers, and the
 * browser's sign-in and hand-over.
 */
const CARD_OWNERS = ["builtin/vault", "optional/computers", "builtin/browser"];

/** Extensions, or single files of one, still asking for themselves until their step of MIPI-198 moves them. Only ever shrinks, and MIPI-204 removes it. */
const NOT_MOVED_YET = [
  // MIPI-203: setting plugs up from chat. The rest of the extension has moved.
  "optional/plugs/manage.ts",
  // MIPI-203
  "builtin/reminders",
  "builtin/memory",
];

/** What a tool needs to ask the owner, or to decide that it must: names, so a re-export or a renamed import counts too. */
const ASKING = [
  "approval",
  "awaitApproval",
  "ApprovalSignal",
  "ApprovalSummaryDoc",
  "untrustedGate",
];

/**
 * Features never decide permission (MIPI-198, `AGENTS.md`): an extension's tool declares what a call does (`action`) and
 * `src/agent/permission.ts` decides whether it runs. So no extension names what a card is made of, but for the ones above.
 */
export function permissionProblems(files: Facts): BoundaryProblem[] {
  const allowed = [...CARD_OWNERS, ...NOT_MOVED_YET].map((name) => `src/extensions/${name}`);
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    const own = extensionOf(file.path);
    if (own === undefined || allowed.includes(own) || allowed.includes(file.path)) continue;
    for (const name of ASKING) {
      const hit = file.words.find(({ value }) => value === name);
      if (hit === undefined) continue;
      problems.push({
        file: file.path,
        line: hit.line,
        specifier: name,
        reason: `${own} asks the owner itself: declare the tool's \`action\` and let core decide (src/agent/permission.ts)`,
      });
    }
  }
  return problems;
}

const CORE = "src/agent/";
/** The model seam: the one place in core that wires a provider into Pi (`src/agent/pi/models.ts`). */
const MODEL_SEAM = "src/agent/pi/";

/**
 * Providers live at the edge (MIPI-77): core code outside the model seam never names an optional extension, so a
 * provider's URLs, setting names and response shapes stay in its own folder. `optional` is the folder names under
 * `src/extensions/optional/`; the match ignores case (`bitwarden` catches `BITWARDEN_API_URL` and
 * `api.bitwarden.com`) and reads only identifiers and string, template and regular-expression text, never comments,
 * where naming one as an example is fine. A problem points at the first line that names the extension.
 */
export function coreProviderProblems(files: Facts, optional: readonly string[]): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    if (!file.path.startsWith(CORE) || file.path.startsWith(MODEL_SEAM)) continue;
    const words = file.words.map(({ value, line }) => ({ value: value.toLowerCase(), line }));
    for (const name of optional) {
      const needle = name.toLowerCase();
      const hits = words.filter((word) => word.value.includes(needle));
      if (hits.length === 0) continue;
      problems.push({
        file: file.path,
        line: Math.min(...hits.map((hit) => hit.line)),
        specifier: name,
        reason: `core names the optional extension "${name}": its URLs, settings and shapes belong in src/extensions/optional/${name}/`,
      });
    }
  }
  return problems;
}
