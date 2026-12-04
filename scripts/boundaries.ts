/**
 * The extension boundary (COD-208): no extension imports another. The tier rules (core imports no extension, an
 * extension imports no door) are oxlint overrides in `.oxlintrc.json`; this covers what a static pattern can't: one
 * extension's folder reaching into a sibling's, for every extension, including ones added later.
 *
 * An extension is a folder under `src/extensions/builtin/` or `src/extensions/optional/`. Its files may import core,
 * `src/lib/` and their own folder, never another extension's folder or the lists beside them (`src/extensions/*.ts`).
 */
import { dirname, join, normalize, relative, sep } from "node:path";

/** One source file: its path from the repo root (`/` separators) and its text. */
export type SourceFile = { readonly path: string; readonly text: string };

export type BoundaryProblem = {
  readonly file: string;
  readonly specifier: string;
  readonly reason: string;
};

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

/** The text without its comments, so an import shown in a comment isn't read as one. Strings are left as they are. */
export function withoutComments(text: string): string {
  return text.replace(
    /\/\*[\s\S]*?\*\/|(^|[^:"'`\\])\/\/[^\n]*/g,
    (_match, before?: string) => before ?? "",
  );
}

/** Every module specifier a file imports or re-exports statically (`import … from`, `export … from`, `import "…"`). */
export function importSpecifiers(text: string): string[] {
  const found: string[] = [];
  const pattern =
    /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']/g;
  for (const match of withoutComments(text).matchAll(pattern)) found.push(match[1]!);
  return found;
}

const toPosix = (path: string): string => path.split(sep).join("/");

/** The problems in `files`: imports from one extension into another, or into the extension lists. */
export function boundaryProblems(files: readonly SourceFile[]): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    const own = extensionOf(file.path);
    if (own === undefined) continue;
    for (const specifier of importSpecifiers(file.text)) {
      if (!specifier.startsWith(".")) continue;
      const target = toPosix(normalize(join(dirname(file.path), specifier)));
      const other = extensionOf(target);
      if (other !== undefined && other !== own) {
        problems.push({
          file: file.path,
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
export function sessionCoreProblems(files: readonly SourceFile[]): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    if (!file.path.startsWith(SESSION_CORE)) continue;
    for (const specifier of importSpecifiers(file.text)) {
      if (!specifier.startsWith(".")) {
        const name = specifier.split("/")[0]!;
        if (HOST_PACKAGES.includes(name)) {
          problems.push({
            file: file.path,
            specifier,
            reason: `the session core never imports ${name}: the host adapts it (src/client/usePiSession.ts, src/client/platform/)`,
          });
        }
        continue;
      }
      const target = toPosix(normalize(join(dirname(file.path), specifier)));
      if (target.startsWith("src/client/") && !target.startsWith(SESSION_CORE)) {
        problems.push({
          file: file.path,
          specifier,
          reason: `the session core imports ${target}: it never reaches the rest of src/client/ (take a Platform or Transport instead)`,
        });
      }
    }
  }
  return problems;
}

/**
 * The module specifiers a file loads when it runs: every static import and re-export but those that are types as a
 * whole statement (`import type …`, `export type …`), which Node's type stripping removes. An inline `{ type X }`
 * still loads its module, so it counts.
 */
export function runtimeSpecifiers(text: string): string[] {
  const found: string[] = [];
  const pattern =
    /(?:^|[\s;])(?:import|export)\s+(type\s+)?(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']/g;
  for (const match of withoutComments(text).matchAll(pattern)) {
    if (match[1] === undefined) found.push(match[2]!);
  }
  return found;
}

/**
 * Scripts that a workflow runs with Node alone, without `pnpm install` (`heartbeat.yml`), must load only Node's own
 * modules and other files under `scripts/`: one value import from `src/` reaches `@earendil-works/*`, and the script
 * dies before its first line. Walks the runtime imports from `entries`; `read` gives a file's text, or undefined.
 */
export function standaloneProblems(
  entries: readonly string[],
  read: (path: string) => string | undefined,
): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = read(file);
    if (text === undefined) {
      problems.push({ file, specifier: file, reason: "the file can't be read" });
      continue;
    }
    for (const specifier of runtimeSpecifiers(text)) {
      if (specifier.startsWith("node:")) continue;
      if (!specifier.startsWith(".")) {
        problems.push({
          file,
          specifier,
          reason: "a script run without pnpm install can load no package (use node: modules)",
        });
        continue;
      }
      const target = toPosix(normalize(join(dirname(file), specifier)));
      if (!target.startsWith("scripts/")) {
        problems.push({
          file,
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
export function redirectErrorProblems(files: readonly SourceFile[]): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    if (!WORKER_SOURCE_DIRS.some((dir) => file.path.startsWith(dir))) continue;
    if (/redirect\s*:\s*["'`]error["'`]/.test(withoutComments(file.text))) {
      problems.push({
        file: file.path,
        specifier: 'redirect: "error"',
        reason: "Workers refuse it; use fetchNoRedirect from src/lib/fetch-no-redirect.ts",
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
 * `src/extensions/optional/`; the match ignores case (`bitwarden` catches `BITWARDEN_ACCESS_TOKEN` and
 * `api.bitwarden.com`) and comments, where naming one as an example is fine.
 */
export function coreProviderProblems(
  files: readonly SourceFile[],
  optional: readonly string[],
): BoundaryProblem[] {
  const problems: BoundaryProblem[] = [];
  for (const file of files) {
    if (!file.path.startsWith(CORE) || file.path.startsWith(MODEL_SEAM)) continue;
    const code = withoutComments(file.text).toLowerCase();
    for (const name of optional) {
      if (!code.includes(name.toLowerCase())) continue;
      problems.push({
        file: file.path,
        specifier: name,
        reason: `core names the optional extension "${name}": its URLs, settings and shapes belong in src/extensions/optional/${name}/`,
      });
    }
  }
  return problems;
}
