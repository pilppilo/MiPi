/**
 * Reads MiPi's source with the TypeScript compiler (MIPI-121): one parser and one checker for the architecture map
 * (`scripts/arch.ts`), the boundary checks (`scripts/boundaries.ts`) and the ledger's code comments
 * (`scripts/ledger.ts`), so `pnpm check` and `pnpm arch:map` read the same imports and never disagree.
 *
 * TypeScript 7 serves its program and checker from the native `tsgo` binary through `typescript/unstable/sync`; the
 * files given here are laid over the disk (`tsconfig.json`, `node_modules`), so unit fixtures and the real repo take
 * the same path. Node only: workerd can't start the binary, so tests that extract run under `node --test`.
 *
 * Whatever it can't read is a diagnostic with `file:line`, never a silent gap. Every list comes back sorted, so the
 * same tree gives the same output.
 */
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, posix, relative, resolve, sep } from "node:path";
import { SyntaxKind } from "typescript/unstable/ast";
import type {
  ArrayLiteralExpression,
  CallExpression,
  ClassDeclaration,
  Expression,
  Node,
  ObjectLiteralExpression,
  SourceFile as TsSourceFile,
  StringLiteral,
  NoSubstitutionTemplateLiteral,
} from "typescript/unstable/ast";
import {
  isArrayLiteralExpression,
  isCallExpression,
  isCaseClause,
  isClassDeclaration,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isJsxText,
  isImportTypeNode,
  isLiteralTypeNode,
  isMethodDeclaration,
  isNoSubstitutionTemplateLiteral,
  isObjectLiteralExpression,
  isPrivateIdentifier,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isRegularExpressionLiteral,
  isShorthandPropertyAssignment,
  isSpreadElement,
  isStringLiteral,
  isTemplateExpression,
  isTemplateHead,
  isTemplateMiddle,
  isTemplateTail,
  isTypeAliasDeclaration,
  isUnionTypeNode,
  isVariableDeclaration,
  skipOuterExpressions,
} from "typescript/unstable/ast/is";
import { createScanner, getLeadingCommentRanges } from "typescript/unstable/ast/scanner";
import type { FileSystem } from "typescript/unstable/fs";
import {
  API,
  type Checker,
  type Project,
  type Symbol as TsSymbol,
  SymbolFlags,
  type Type,
  TypeFlags,
} from "typescript/unstable/sync";

import {
  type AgentMethodFacts,
  type Diagnostic,
  type Extraction,
  type ExtractOptions,
  type FileFacts,
  type ImportRef,
  type ImportTarget,
  type LedgerMarker,
  type ListedItem,
  type SourceFile,
  type ToolDefinition,
} from "./ts-facts.ts";

export { formatDiagnostic } from "./ts-facts.ts";
export type {
  AgentMethodFacts,
  Diagnostic,
  Extraction,
  ExtractOptions,
  FileFacts,
  ImportRef,
  ImportTarget,
  LedgerMarker,
  ListedItem,
  Place,
  SourceFile,
  ToolDefinition,
} from "./ts-facts.ts";

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The source folders every reader shares: `pnpm check`, `pnpm ledger` and `pnpm arch:map` read the same files. */
export const SOURCE_DIRS = ["src", "scripts", "test"] as const;

/** `.ts` and `.tsx` files under `directory`, without linked folders or `fixtures/`. */
function sourcePaths(directory: string): string[] {
  let entries;
  try {
    if (!lstatSync(directory).isDirectory()) return [];
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (entry.isSymbolicLink()) return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : sourcePaths(path);
    return entry.isFile() && /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

/** The repo's source files under `root`, paths with `/` and text with LF line endings (a Windows checkout reads the same). */
export function readSourceFiles(root: string, dirs: readonly string[] = SOURCE_DIRS): SourceFile[] {
  return dirs
    .flatMap((dir) => sourcePaths(join(root, dir)))
    .map((path) => ({
      path: relative(root, path).split(sep).join("/"),
      text: readFileSync(path, "utf8").replace(/\r\n/g, "\n"),
    }))
    .sort((a, b) => byString(a.path, b.path));
}

/** Reads the repo at `root` and extracts it. */
export const extractRepo = (root: string): Extraction => extract(readSourceFiles(root), { root });

const FIXTURE_ROOT = "/__mipi_extract__";
const TS_FILE = /\.(ts|tsx|mts|cts)$/;
const MARKER_PREFIX = "pi-ledger L";

/** Windows disks ignore case, and the compiler may ask for `c:/…` where the overlay holds `C:/…`. */
const fold = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);

/** `C:` or `C:/`, `/`, `.`: where walking up a path stops. */
const isRoot = (path: string): boolean =>
  path === "/" || path === "." || /^[A-Za-z]:\/?$/.test(path);

/**
 * The files laid over the disk: `readFile`, `fileExists`, `directoryExists`, listings and `realpath` answer from
 * `overlay` first (keys compared case-insensitively on Windows) and fall back to the real filesystem (`undefined`)
 * for everything else. A listing of a folder that also exists on disk merges the two.
 */
export function overlayFileSystem(overlay: ReadonlyMap<string, string>): FileSystem {
  const content = new Map<string, string>();
  const directories = new Map<string, Set<string>>();
  const files = new Map<string, Set<string>>();
  const spelled = new Map<string, string>();
  const add = (map: Map<string, Set<string>>, parent: string, name: string): void => {
    const key = fold(parent);
    map.set(key, (map.get(key) ?? new Set()).add(name));
  };
  for (const [path, text] of overlay) {
    content.set(fold(path), text);
    spelled.set(fold(path), path);
    let child = path;
    let parent = posix.dirname(path);
    add(files, parent, posix.basename(path));
    while (!isRoot(parent)) {
      spelled.set(fold(parent), parent);
      child = parent;
      parent = posix.dirname(child);
      if (child === parent) break;
      add(directories, parent, posix.basename(child));
    }
  }
  const isDirectory = (path: string): boolean =>
    files.has(fold(path)) || directories.has(fold(path));
  return {
    readFile: (path) => content.get(fold(path)),
    fileExists: (path) => (content.has(fold(path)) ? true : undefined),
    directoryExists: (path) => (isDirectory(path) ? true : undefined),
    getAccessibleEntries: (path) => {
      if (!isDirectory(path)) return undefined;
      const entries = {
        files: new Set(files.get(fold(path))),
        directories: new Set(directories.get(fold(path))),
      };
      // Only a real folder on disk is merged: a file (or a link) at the same path is left out, never a throw.
      let disk: Dirent[] = [];
      try {
        if (lstatSync(path).isDirectory()) disk = readdirSync(path, { withFileTypes: true });
      } catch {
        // Missing or unreadable: the overlay alone answers.
      }
      for (const entry of disk) {
        if (entry.isDirectory()) entries.directories.add(entry.name);
        else if (entry.isFile()) entries.files.add(entry.name);
      }
      return {
        files: [...entries.files].sort(byString),
        directories: [...entries.directories].sort(byString),
      };
    },
    realpath: (path) => spelled.get(fold(path)),
  };
}

/** The leading doc comment of a file: the first `/** … *\/` with only line comments before it. */
function docOf(text: string): string {
  for (const range of getLeadingCommentRanges(text, 0) ?? []) {
    const comment = text.slice(range.pos, range.end);
    if (range.kind === SyntaxKind.SingleLineCommentTrivia) continue;
    // `/**/` is an empty block comment, not a doc comment.
    if (!comment.startsWith("/**") || comment.length < 5) return "";
    return comment
      .slice(3, -2)
      .split("\n")
      .map((line) => {
        const trimmed = line.trimStart();
        const body = trimmed.startsWith("*") ? trimmed.slice(1) : trimmed;
        return (body.startsWith(" ") ? body.slice(1) : body).trimEnd();
      })
      .join("\n")
      .trim();
  }
  return "";
}

/**
 * Where the parsed file holds text that isn't code: string, template and regular-expression literals and JSX text.
 * The scanner alone can't tell `/[/*]/` or `<a>http://x</a>` from a comment; the syntax tree can.
 */
function literalRanges(sourceFile: TsSourceFile): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  const visit = (node: Node): void => {
    if (isJsxText(node)) ranges.push({ start: node.pos, end: node.end });
    else if (
      isStringLiteral(node) ||
      isNoSubstitutionTemplateLiteral(node) ||
      isTemplateHead(node) ||
      isTemplateMiddle(node) ||
      isTemplateTail(node) ||
      isRegularExpressionLiteral(node)
    )
      ranges.push({ start: node.getStart(), end: node.end });
    node.forEachChild(visit, (nodes) => {
      for (const child of nodes) visit(child);
      return undefined;
    });
  };
  visit(sourceFile);
  return ranges.sort((a, b) => a.start - b.start);
}

/**
 * Every comment in the file: the TypeScript scanner reads the whole text with its trivia, and steps over the literal
 * ranges the syntax tree marks, so a comment before a closing `}`, `]` or `)`, in an empty block, or between a
 * keyword and its `(` is found, and a string or template that spells one is not.
 */
function commentsOf(sourceFile: TsSourceFile): { pos: number; end: number }[] {
  const text = sourceFile.text;
  const literals = literalRanges(sourceFile);
  let next = 0;
  /** The end of the literal `pos` falls in, if it falls in one. Positions only grow, so one pass suffices. */
  const literalAt = (pos: number): number | undefined => {
    while (next < literals.length && literals[next]!.end <= pos) next++;
    const range = literals[next];
    return range !== undefined && range.start <= pos ? range.end : undefined;
  };
  const scanner = createScanner(false, sourceFile.languageVariant, text);
  const comments: { pos: number; end: number }[] = [];
  for (let token = scanner.scan(); token !== SyntaxKind.EndOfFile; token = scanner.scan()) {
    const start = scanner.getTokenStart();
    const skipTo = literalAt(start);
    if (skipTo !== undefined) {
      scanner.resetTokenState(skipTo);
      continue;
    }
    if (token === SyntaxKind.SingleLineCommentTrivia || token === SyntaxKind.MultiLineCommentTrivia)
      comments.push({ pos: start, end: scanner.getTokenEnd() });
  }
  return comments;
}

/** `pi-ledger L<n>` in the comments only, so a string or a template that spells one is never a marker. */
function markersOf(path: string, sourceFile: TsSourceFile, lineOf: (pos: number) => number) {
  const markers: LedgerMarker[] = [];
  for (const { pos, end } of commentsOf(sourceFile)) {
    const comment = sourceFile.text.slice(pos, end);
    let from = comment.indexOf(MARKER_PREFIX);
    while (from >= 0) {
      let digits = from + MARKER_PREFIX.length;
      while (digits < comment.length && comment[digits]! >= "0" && comment[digits]! <= "9")
        digits++;
      if (digits > from + MARKER_PREFIX.length) {
        markers.push({
          id: comment.slice(from + MARKER_PREFIX.length - 1, digits),
          file: path,
          line: lineOf(pos + from),
        });
      }
      from = comment.indexOf(MARKER_PREFIX, digits);
    }
  }
  return markers;
}

const isStringy = (node: Node): node is StringLiteral | NoSubstitutionTemplateLiteral =>
  isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node);

/** A template literal as written, without its backticks (`/api/relay/${id}`). */
function templateText(node: Node): string | undefined {
  if (isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (!isTemplateExpression(node)) return undefined;
  return node.getText().slice(1, -1);
}

/** A `case` label that names a Worker route (`case "GET /api/health":`). */
const isRouteLabel = (value: string): boolean =>
  /^(GET|POST|PUT|PATCH|DELETE) \/api(\/|$)/.test(value);

const packageName = (specifier: string): string => {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
};

interface PendingImport {
  readonly file: string;
  readonly specifier: string;
  readonly line: number;
  readonly form: ImportRef["form"];
  readonly typeOnly: boolean;
  readonly node: Node;
}

/** Reads `files` with the TypeScript compiler. Starts the `tsgo` binary for the call and stops it after. */
export function extract(files: readonly SourceFile[], options: ExtractOptions = {}): Extraction {
  // Absolute on every platform (`C:/__mipi_extract__` on Windows): the compiler refuses a relative root.
  const root = resolve(options.root ?? FIXTURE_ROOT)
    .split("\\")
    .join("/")
    .replace(/\/+$/, "");
  const absolute = (path: string): string => `${root}/${path}`;
  // A node handle's path is the compiler's canonical form, which is lower case on Windows' case-insensitive disks.
  const prefix = fold(`${root}/`);

  const sorted = [...files]
    .filter((file) => TS_FILE.test(file.path))
    .sort((a, b) => byString(a.path, b.path));
  const known = new Set(sorted.map((file) => file.path));
  const knownFolded = new Map(sorted.map((file) => [fold(file.path), file.path]));
  const relativeOf = (path: string): string | undefined => {
    if (!fold(path).startsWith(prefix)) return undefined;
    const rest = path.slice(prefix.length);
    return knownFolded.get(fold(rest)) ?? rest;
  };

  const realConfig = options.root !== undefined && existsSync(join(options.root, "tsconfig.json"));
  const configPath = absolute("tsconfig.ts-extract.json");
  const overlay = new Map<string, string>(sorted.map((file) => [absolute(file.path), file.text]));
  overlay.set(
    configPath,
    JSON.stringify({
      ...(realConfig ? { extends: "./tsconfig.json" } : {}),
      compilerOptions: {
        allowImportingTsExtensions: true,
        jsx: "react-jsx",
        module: "ESNext",
        moduleResolution: "Bundler",
        noEmit: true,
        skipLibCheck: true,
        strict: true,
        target: "ES2022",
        ...(realConfig ? {} : { lib: ["ES2024"], types: [] }),
      },
      // `files` alone would add to the `include` it inherits from tsconfig.json; this program is exactly the files given.
      files: sorted.map((file) => absolute(file.path)),
      include: [],
    }),
  );

  const api = new API({ cwd: root, fs: overlayFileSystem(overlay) });
  try {
    const snapshot = api.updateSnapshot({ openProject: configPath });
    const project = snapshot.getProject(configPath) ?? snapshot.getProjects()[0];
    if (project === undefined) throw new Error(`TypeScript opened no project for ${configPath}`);
    return read(project, sorted, known, absolute, relativeOf);
  } finally {
    api.close();
  }
}

function read(
  project: Project,
  sorted: readonly SourceFile[],
  known: ReadonlySet<string>,
  absolute: (path: string) => string,
  relativeOf: (path: string) => string | undefined,
): Extraction {
  const checker = project.checker;
  const diagnostics: Diagnostic[] = [];
  const parsed = new Map<string, TsSourceFile>();
  for (const file of sorted) {
    const sourceFile = project.program.getSourceFile(absolute(file.path));
    if (sourceFile === undefined) {
      diagnostics.push({ file: file.path, line: 1, message: "TypeScript did not load this file" });
      continue;
    }
    parsed.set(file.path, sourceFile);
  }
  const lineIn = (sourceFile: TsSourceFile) => (pos: number) =>
    sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  const lineOfNode = (node: Node): number => lineIn(node.getSourceFile())(node.getStart());
  const pathOfNode = (node: Node): string =>
    relativeOf(node.getSourceFile().fileName) ?? node.getSourceFile().fileName;

  // ── Per file: imports, comments, literals ───────────────────────────────────────────────────────────────────
  const pending: PendingImport[] = [];
  const partial = new Map<string, Omit<FileFacts, "imports">>();
  const objectLiterals: { file: string; object: ObjectLiteralExpression; name?: Node }[] = [];
  const caseExpressions: { file: string; node: Expression }[] = [];
  const caseLists = new Map<string, { value: string; line: number; pos: number }[]>();
  const routeSets = new Map<string, Set<string>>();
  const workerCalls: { file: string; call: CallExpression; name: string; nameNode: Node }[] = [];

  for (const [path, sourceFile] of parsed) {
    const lineOf = lineIn(sourceFile);
    const redirectError: number[] = [];
    const words: { value: string; line: number }[] = [];
    const word = (value: string, node: Node): void => {
      words.push({ value, line: lineOf(node.getStart()) });
    };
    const cases: { value: string; line: number; pos: number }[] = [];
    caseLists.set(path, cases);
    const literals: { value: string; line: number }[] = [];
    const routes = new Set<string>();
    routeSets.set(path, routes);
    const inWorker = path.startsWith("src/worker/");
    const visit = (node: Node): void => {
      if (isImportDeclaration(node) && isStringy(node.moduleSpecifier)) {
        pending.push({
          file: path,
          specifier: node.moduleSpecifier.text,
          line: lineOf(node.moduleSpecifier.getStart()),
          form: "static",
          typeOnly: node.importClause?.phaseModifier === SyntaxKind.TypeKeyword,
          node: node.moduleSpecifier,
        });
      } else if (isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
        if (isStringy(node.moduleSpecifier)) {
          pending.push({
            file: path,
            specifier: node.moduleSpecifier.text,
            line: lineOf(node.moduleSpecifier.getStart()),
            form: "static",
            typeOnly: node.isTypeOnly,
            node: node.moduleSpecifier,
          });
        }
      } else if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
        const first = node.arguments[0];
        const argument = first === undefined ? undefined : skipOuterExpressions(first);
        if (first !== undefined && argument === first && isStringy(argument)) {
          pending.push({
            file: path,
            specifier: argument.text,
            line: lineOf(argument.getStart()),
            form: "dynamic",
            typeOnly: false,
            node: argument,
          });
        } else {
          // TypeScript resolves only a bare string argument: `import(("./b.ts"))` is `Promise<any>` to it too.
          const wrapped = argument !== undefined && isStringy(argument);
          diagnostics.push({
            file: path,
            line: lineOf(node.getStart()),
            message: wrapped
              ? `import() of a wrapped string: TypeScript doesn't resolve it; write import("${argument.text}")`
              : "import() of something that isn't a string literal: the import graph can't follow it",
          });
        }
      } else if (
        isImportTypeNode(node) &&
        isLiteralTypeNode(node.argument) &&
        isStringy(node.argument.literal)
      ) {
        pending.push({
          file: path,
          specifier: node.argument.literal.text,
          line: lineOf(node.argument.getStart()),
          form: "type",
          typeOnly: true,
          node: node.argument.literal,
        });
      }

      if (isPropertyAssignment(node)) {
        const name = node.name;
        const key = isIdentifier(name) ? name.text : isStringy(name) ? name.text : undefined;
        const value = skipOuterExpressions(node.initializer);
        if (key === "redirect" && isStringy(value) && value.text === "error")
          redirectError.push(lineOf(node.getStart()));
      }
      if (isObjectLiteralExpression(node)) {
        // The object's own `name`, unless a spread after it may override it: then the checker's type decides.
        let name: Node | undefined;
        let spreads = false;
        for (const property of node.properties) {
          const own = ownNameValue(property);
          if (own !== undefined) {
            name = own;
            spreads = false;
          } else if (property.kind === SyntaxKind.SpreadAssignment) spreads = true;
        }
        if (name !== undefined || spreads)
          objectLiterals.push({
            file: path,
            object: node,
            ...(name === undefined || spreads ? {} : { name }),
          });
      }
      if (isIdentifier(node) || isPrivateIdentifier(node)) word(node.text, node);
      if (isStringy(node)) {
        word(node.text, node);
        literals.push({ value: node.text, line: lineOf(node.getStart()) });
      }
      if (isTemplateExpression(node)) {
        word(node.head.text, node.head);
        for (const span of node.templateSpans) word(span.literal.text, span.literal);
      }
      // `/api\.bitwarden\.com/` names a provider as surely as a string does; escapes don't hide it.
      if (isRegularExpressionLiteral(node)) word(node.text.replace(/\\/g, ""), node);
      if (isCaseClause(node)) {
        const value = skipOuterExpressions(node.expression);
        if (isStringy(value)) {
          cases.push({ value: value.text, line: lineOf(node.getStart()), pos: node.getStart() });
          if (inWorker && isRouteLabel(value.text)) routes.add(value.text);
        } else caseExpressions.push({ file: path, node: value });
      }
      if (inWorker) {
        const literal = isStringy(node) ? node.text : templateText(node);
        if (literal !== undefined && (literal === "/api" || literal.startsWith("/api/")))
          routes.add(literal);
        if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
          const nameNode = node.expression.name;
          if (isIdentifier(nameNode))
            workerCalls.push({ file: path, call: node, name: nameNode.text, nameNode });
        }
      }
      node.forEachChild(visit, (nodes) => {
        for (const child of nodes) visit(child);
        return undefined;
      });
    };
    visit(sourceFile);
    partial.set(path, {
      path,
      lines: sourceFile.text.split("\n").length,
      doc: docOf(sourceFile.text),
      markers: markersOf(path, sourceFile, lineOf),
      redirectError,
      words,
      literals,
      cases: [],
      routes: [],
    });
  }

  // Case labels that aren't plain strings (a constant, `Kind.X`): the checker gives their literal type.
  if (caseExpressions.length > 0) {
    const types = checker.getTypeAtLocation(caseExpressions.map((entry) => entry.node));
    caseExpressions.forEach((entry, index) => {
      const type = types[index];
      if (type === undefined || !type.isStringLiteralType()) return;
      const value = String(type.value);
      const pos = entry.node.getStart();
      caseLists.get(entry.file)!.push({ value, line: lineOfNode(entry.node), pos });
      if (entry.file.startsWith("src/worker/") && isRouteLabel(value))
        routeSets.get(entry.file)!.add(value);
    });
  }
  for (const [path, rest] of partial) {
    partial.set(path, {
      ...rest,
      cases: caseLists
        .get(path)!
        .sort((a, b) => a.pos - b.pos)
        .map(({ value, line }) => ({ value, line })),
      routes: [...routeSets.get(path)!].sort(byString),
    });
  }

  // ── Module resolution: the checker's module symbol for each relative specifier ─────────────────────────────
  const relative = pending.filter((entry) => entry.specifier.startsWith("."));
  const moduleSymbols =
    relative.length === 0 ? [] : checker.getSymbolAtLocation(relative.map((e) => e.node));
  const resolvedPath = new Map<PendingImport, string | undefined>();
  relative.forEach((entry, index) => {
    const declaration = moduleSymbols[index]?.declarations[0];
    resolvedPath.set(entry, declaration === undefined ? undefined : relativeOf(declaration.path));
  });
  const imports = new Map<string, ImportRef[]>();
  for (const entry of pending) {
    let target: ImportTarget;
    if (!entry.specifier.startsWith(".")) {
      target = { kind: "package", name: packageName(entry.specifier) };
    } else {
      const path = resolvedPath.get(entry);
      // Vite's `?raw`, `?url` and the like name the same file.
      const bare = entry.specifier.replace(/[?#].*$/, "");
      const normalized = normalize(join(dirname(entry.file), bare))
        .split("\\")
        .join("/");
      if (path !== undefined && known.has(path)) target = { kind: "file", path };
      // A stylesheet, font or image: no source file, or only an ambient `declare module "*.css"` (vite/client).
      else if (
        !TS_FILE.test(normalized) &&
        /\.[a-z0-9]+$/i.test(normalized) &&
        !/\.(js|jsx|mjs|cjs)$/.test(normalized)
      )
        target = { kind: "asset", path: normalized };
      // A file in the checkout the walk doesn't read (`worker-configuration.d.ts`); never one in node_modules.
      else if (path !== undefined && !path.split("/").includes("node_modules"))
        target = { kind: "file", path };
      else {
        diagnostics.push({
          file: entry.file,
          line: entry.line,
          message: `"${entry.specifier}" doesn't resolve to a file TypeScript can read`,
        });
        target = { kind: "file", path: normalized };
      }
    }
    const list = imports.get(entry.file) ?? [];
    list.push({
      specifier: entry.specifier,
      line: entry.line,
      form: entry.form,
      typeOnly: entry.typeOnly,
      target,
    });
    imports.set(entry.file, list);
  }

  const facts = new Map<string, FileFacts>();
  for (const [path, rest] of partial)
    facts.set(path, { ...rest, imports: imports.get(path) ?? [] });

  // ── Tools: objects whose contextual type is `ToolRegistration`, by the literal type of their `name` ──────────
  // The `name` is the object's own property, or one it spreads in (`...webFetchDefinition`), followed by the checker.
  const toolCandidates = objectLiterals.filter(
    (entry) =>
      entry.file.startsWith("src/") &&
      !entry.file.startsWith("src/client/") &&
      entry.file !== "src/extensions/profiles.ts",
  );
  const registrations = toolCandidates.filter((entry) =>
    isToolRegistration(checker.getContextualType(entry.object)),
  );
  const nameNodes: { file: string; node: Node }[] = [];
  // A spread whose `name` is declared by a type (`const def: { readonly name: "x" } = …`), not an object property:
  // the property symbol's own type decides, placed at that declaration.
  const typedNames: { file: string; line: number; property: TsSymbol }[] = [];
  for (const entry of registrations) {
    if (entry.name !== undefined) {
      nameNodes.push({ file: entry.file, node: entry.name });
      continue;
    }
    const type = checker.getTypeAtLocation(entry.object);
    const property = type === undefined ? undefined : checker.getPropertyOfType(type, "name");
    const declaration = property?.valueDeclaration?.resolve();
    const value = declaration === undefined ? undefined : ownNameValue(declaration);
    if (declaration !== undefined && value !== undefined) {
      nameNodes.push({ file: pathOfNode(declaration), node: value });
    } else if (property !== undefined) {
      // A type's member has no value declaration; its first declaration is where the name is written.
      const declared = declaration ?? property.declarations[0]?.resolve();
      typedNames.push(
        declared === undefined
          ? { file: entry.file, line: lineOfNode(entry.object), property }
          : { file: pathOfNode(declared), line: lineOfNode(declared), property },
      );
    } else {
      diagnostics.push({
        file: entry.file,
        line: lineOfNode(entry.object),
        message:
          "a ToolRegistration whose name can't be traced to a property: the tool can't be listed",
      });
    }
  }
  const tools: ToolDefinition[] = [];
  const addTool = (tool: ToolDefinition): void => {
    if (!tools.some((t) => t.name === tool.name && t.file === tool.file && t.line === tool.line))
      tools.push(tool);
  };
  const typedNameTypes =
    typedNames.length === 0
      ? []
      : checker.getTypeOfSymbol(typedNames.map((entry) => entry.property));
  typedNames.forEach((entry, index) => {
    const type = typedNameTypes[index];
    if (type === undefined || !type.isStringLiteralType()) {
      diagnostics.push({
        file: entry.file,
        line: entry.line,
        message: "a ToolRegistration whose name isn't a string constant: the tool can't be listed",
      });
      return;
    }
    addTool({ name: String(type.value), file: entry.file, line: entry.line });
  });
  const nameTypes =
    nameNodes.length === 0 ? [] : checker.getTypeAtLocation(nameNodes.map((entry) => entry.node));
  nameNodes.forEach((entry, index) => {
    const type = nameTypes[index];
    if (type === undefined || !type.isStringLiteralType()) {
      diagnostics.push({
        file: entry.file,
        line: lineOfNode(entry.node),
        message: "a ToolRegistration whose name isn't a string constant: the tool can't be listed",
      });
      return;
    }
    addTool({ name: String(type.value), file: entry.file, line: lineOfNode(entry.node) });
  });
  tools.sort((a, b) => byString(a.name, b.name) || byString(a.file, b.file) || a.line - b.line);

  // ── The door and extension lists ───────────────────────────────────────────────────────────────────────────
  const list = (file: string, exportName: string): ListedItem[] => {
    const sourceFile = parsed.get(file);
    if (sourceFile === undefined) return [];
    const declaration = findVariable(sourceFile, exportName);
    if (declaration === undefined) {
      diagnostics.push({ file, line: 1, message: `no ${exportName} declared here` });
      return [];
    }
    return listItems(checker, declaration, file, lineOfNode, pathOfNode, diagnostics);
  };

  // ── MipiAgent's methods and the Worker's calls to them ─────────────────────────────────────────────────────
  const agentMethods: AgentMethodFacts[] = [];
  const agentDo = parsed.get("src/agent/agent-do.ts");
  const agentClass = agentDo === undefined ? undefined : findClass(agentDo, "MipiAgent");
  if (agentDo !== undefined && agentClass === undefined)
    diagnostics.push({
      file: "src/agent/agent-do.ts",
      line: 1,
      message: "no class MipiAgent declared here",
    });
  const methods: { name: string; line: number; node: Node }[] = [];
  for (const member of agentClass?.members ?? []) {
    if (!isMethodDeclaration(member) || !isIdentifier(member.name)) continue;
    // Only public instance methods are RPC endpoints of the Durable Object.
    if (
      member.modifiers?.some((modifier) =>
        [SyntaxKind.PrivateKeyword, SyntaxKind.ProtectedKeyword, SyntaxKind.StaticKeyword].includes(
          modifier.kind,
        ),
      )
    )
      continue;
    const name = member.name.text;
    if (methods.some((method) => method.name === name)) continue;
    methods.push({ name, line: lineOfNode(member.name), node: member });
  }
  // A Worker call reaches MipiAgent when the checker says so: the method is MipiAgent's own (an RPC stub keeps its
  // declaration), the receiver is a `DurableObjectStub<MipiAgent>` (its `fetch`), or the method is declared on an
  // interface MipiAgent satisfies (a port like `RelayAgent`). A fixture without stub types falls back to the name.
  const agentType =
    agentClass?.name === undefined ? undefined : checker.getTypeAtLocation(agentClass.name);
  // Without the Workers types (a fixture) a stub's methods don't resolve; only then does the name alone decide.
  const stubTypes =
    checker.resolveName("DurableObjectStub", SymbolFlags.Type, undefined, false) !== undefined;
  const methodNames = new Set(methods.map((method) => method.name));
  const named = workerCalls.filter((call) => methods.some((method) => method.name === call.name));
  const callSymbols =
    named.length === 0 ? [] : checker.getSymbolAtLocation(named.map((c) => c.nameNode));
  const callers = new Map<string, Set<string>>();
  named.forEach((call, index) => {
    const symbol = callSymbols[index];
    if (reachesAgent(checker, call.call, symbol, { agentType, stubTypes, methodNames, relativeOf }))
      callers.set(call.name, (callers.get(call.name) ?? new Set()).add(call.file));
  });
  for (const method of methods) {
    agentMethods.push({
      name: method.name,
      line: method.line,
      calledFrom: [...(callers.get(method.name) ?? [])].sort(byString),
    });
  }

  // ── The wire unions ─────────────────────────────────────────────────────────────────────────────────────────
  const protocol = parsed.get("src/protocol.ts");
  const union = (name: string): string[] =>
    protocol === undefined ? [] : unionMembers(checker, protocol, name, lineOfNode, diagnostics);

  return {
    files: facts,
    diagnostics: diagnostics.sort(
      (a, b) => byString(a.file, b.file) || a.line - b.line || byString(a.message, b.message),
    ),
    doors: list("src/doors/index.ts", "DOORS"),
    builtInExtensions: list("src/extensions/builtins.ts", "BUILT_IN_EXTENSIONS"),
    optionalExtensions: list("src/extensions/optional.ts", "OPTIONAL_EXTENSIONS"),
    tools,
    agentMethods,
    clientCommands: union("ClientCommand"),
    serverEvents: union("ServerEvent"),
  };
}

/**
 * Whether a Worker call reaches `MipiAgent`, by the checker: the method is MipiAgent's own (an RPC stub keeps its
 * declaration); the receiver is a `DurableObjectStub<MipiAgent>`, also through `?.` (its `fetch`); or the receiver is a
 * port declared in `src/` (an interface or a type alias, like `RelayAgent`) whose every member is a public MipiAgent
 * method and which MipiAgent satisfies. The name alone decides only in a fixture without the Workers types.
 */
function reachesAgent(
  checker: Checker,
  call: CallExpression,
  symbol: TsSymbol | undefined,
  context: {
    readonly agentType: Type | undefined;
    readonly stubTypes: boolean;
    readonly methodNames: ReadonlySet<string>;
    readonly relativeOf: (path: string) => string | undefined;
  },
): boolean {
  const { agentType, stubTypes, methodNames, relativeOf } = context;
  if (symbol === undefined || symbol.declarations.length === 0) return !stubTypes;
  if (
    symbol.declarations.some(
      (declaration) => relativeOf(declaration.path) === "src/agent/agent-do.ts",
    )
  )
    return true;
  if (agentType === undefined || !isPropertyAccessExpression(call.expression)) return false;
  const receiver = checker.getTypeAtLocation(call.expression.expression);
  if (receiver === undefined) return false;
  // `stub?.fetch()`: the receiver is `DurableObjectStub<MipiAgent> | undefined`; read the parts that aren't nullish.
  const parts = (receiver.isUnionType() ? (receiver.getTypes() ?? []) : [receiver]).filter(
    (part) => (part.flags & (TypeFlags.Undefined | TypeFlags.Null)) === 0,
  );
  if (parts.length === 0) return false;
  const isAgent = (type: Type): boolean => type.getSymbol()?.name === "MipiAgent";
  const stubOf = (type: Type): boolean => {
    if (type.getAliasSymbol()?.name === "DurableObjectStub")
      return type.getAliasTypeArguments().some(isAgent);
    return (
      type.getSymbol()?.name === "DurableObjectStub" &&
      type.isTypeReference() &&
      checker.getTypeArguments(type).some(isAgent)
    );
  };
  if (parts.every(stubOf)) return true;
  const isPort = (type: Type): boolean => {
    // A named port only: an interface or a type alias, never the type of some object value.
    const alias = type.getAliasSymbol();
    const named =
      alias !== undefined && (alias.flags & SymbolFlags.TypeAlias) !== 0
        ? alias
        : (type.getSymbol()?.flags ?? 0) & SymbolFlags.Interface
          ? type.getSymbol()
          : undefined;
    const declared = named?.declarations ?? [];
    if (!declared.some((declaration) => relativeOf(declaration.path)?.startsWith("src/") === true))
      return false;
    const members = checker.getPropertiesOfType(type);
    return (
      members.length > 0 &&
      members.every((member) => methodNames.has(member.name)) &&
      checker.isTypeAssignableTo(agentType, type)
    );
  };
  return parts.every(isPort);
}

/** The value of a `name` property: `name: x`, `"name": x` or shorthand `name`; undefined for anything else. */
function ownNameValue(node: Node): Node | undefined {
  if (isPropertyAssignment(node)) {
    const key = isIdentifier(node.name) || isStringy(node.name) ? node.name.text : undefined;
    return key === "name" ? node.initializer : undefined;
  }
  if (isShorthandPropertyAssignment(node) && isIdentifier(node.name) && node.name.text === "name")
    return node.name;
  return undefined;
}

/** A contextual type that is MiPi's (or Pi's) `ToolRegistration`, or an intersection or union holding it. */
function isToolRegistration(type: ReturnType<Checker["getContextualType"]>): boolean {
  if (type === undefined) return false;
  if (
    type.getAliasSymbol()?.name === "ToolRegistration" ||
    type.getSymbol()?.name === "ToolRegistration"
  )
    return true;
  if (type.isIntersectionType() || type.isUnionType())
    return (type.getTypes() ?? []).some((part) => isToolRegistration(part));
  return false;
}

function findVariable(sourceFile: TsSourceFile, name: string) {
  for (const statement of sourceFile.statements) {
    if (statement.kind !== SyntaxKind.VariableStatement) continue;
    let found: ReturnType<typeof firstDeclaration>;
    statement.forEachChild((child) => {
      found ??= firstDeclaration(child, name);
      return undefined;
    });
    if (found !== undefined) return found;
  }
  return undefined;
}

function firstDeclaration(node: Node, name: string) {
  if (node.kind !== SyntaxKind.VariableDeclarationList) return undefined;
  let found;
  node.forEachChild(
    () => undefined,
    (nodes) => {
      for (const declaration of nodes)
        if (
          isVariableDeclaration(declaration) &&
          isIdentifier(declaration.name) &&
          declaration.name.text === name
        )
          found ??= declaration;
      return undefined;
    },
  );
  return found as (Node & { readonly initializer?: Expression }) | undefined;
}

function findClass(sourceFile: TsSourceFile, name: string): ClassDeclaration | undefined {
  for (const statement of sourceFile.statements)
    if (isClassDeclaration(statement) && statement.name?.text === name) return statement;
  return undefined;
}

/**
 * The items of a list (`DOORS`, `BUILT_IN_EXTENSIONS`): each array element resolved through the checker to the file
 * that declares it; a spread (`...OTHER`) follows that symbol's own array, in place.
 */
function listItems(
  checker: Checker,
  declaration: Node & { readonly initializer?: Expression },
  file: string,
  lineOfNode: (node: Node) => number,
  pathOfNode: (node: Node) => string,
  diagnostics: Diagnostic[],
  seen: Set<Node> = new Set(),
): ListedItem[] {
  if (seen.has(declaration)) return [];
  seen.add(declaration);
  const initializer =
    declaration.initializer === undefined
      ? undefined
      : skipOuterExpressions(declaration.initializer);
  if (initializer === undefined || !isArrayLiteralExpression(initializer)) {
    diagnostics.push({
      file,
      line: lineOfNode(declaration),
      message: "the list isn't an array literal: its items can't be read",
    });
    return [];
  }
  const items: ListedItem[] = [];
  for (const element of (initializer as ArrayLiteralExpression).elements) {
    // `[webDoor as DoorRegistration]`, `[...(CORE_SET as const)]`: the name inside the assertion.
    const expression = skipOuterExpressions(
      isSpreadElement(element) ? element.expression : element,
    );
    const symbol = resolved(checker, expression);
    const target = symbol?.valueDeclaration?.resolve();
    if (symbol === undefined || target === undefined) {
      diagnostics.push({
        file,
        line: lineOfNode(element),
        message: `"${expression.getText()}" in the list doesn't resolve to a declaration`,
      });
      continue;
    }
    if (isSpreadElement(element)) {
      if (isVariableDeclaration(target)) {
        items.push(
          ...listItems(
            checker,
            target,
            pathOfNode(target),
            lineOfNode,
            pathOfNode,
            diagnostics,
            seen,
          ),
        );
      } else {
        diagnostics.push({
          file,
          line: lineOfNode(element),
          message: "a spread of something that isn't a list",
        });
      }
      continue;
    }
    items.push({ symbol: symbol.name, folder: folderOf(pathOfNode(target)) });
  }
  return items;
}

/**
 * The door or extension folder a declaration lives in: `src/doors/<name>`, `src/extensions/builtin/<name>` or
 * `src/extensions/optional/<name>`, however deep inside it the registration is built.
 */
function folderOf(path: string): string {
  const parts = path.split("/");
  if (parts[0] === "src" && parts[1] === "doors" && parts.length > 3)
    return parts.slice(0, 3).join("/");
  if (
    parts[0] === "src" &&
    parts[1] === "extensions" &&
    (parts[2] === "builtin" || parts[2] === "optional") &&
    parts.length > 4
  )
    return parts.slice(0, 4).join("/");
  return posix.dirname(path);
}

/** The symbol an expression names, through imports and re-exports. */
function resolved(checker: Checker, expression: Expression): TsSymbol | undefined {
  const symbol = checker.getSymbolAtLocation(expression);
  if (symbol === undefined) return undefined;
  // An import or re-export, followed to what it names.
  const aliased =
    (symbol.flags & SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
  return checker.isUnknownSymbol(aliased) ? undefined : aliased;
}

/** The `type` string of each member of a union alias, read from the checker's types. */
function unionMembers(
  checker: Checker,
  protocol: TsSourceFile,
  name: string,
  lineOfNode: (node: Node) => number,
  diagnostics: Diagnostic[],
): string[] {
  const alias = protocol.statements.find(
    (statement) => isTypeAliasDeclaration(statement) && statement.name.text === name,
  );
  if (alias === undefined || !isTypeAliasDeclaration(alias)) {
    diagnostics.push({
      file: "src/protocol.ts",
      line: 1,
      message: `no type ${name} declared here`,
    });
    return [];
  }
  // The union's own members in source order, each through the checker (a named member type is followed).
  const nodes = isUnionTypeNode(alias.type) ? [...alias.type.types] : [alias.type];
  const members = checker
    .getTypeAtLocation(nodes)
    .flatMap((type) =>
      type === undefined ? [] : type.isUnionType() ? (type.getTypes() ?? []) : [type],
    );
  const values: string[] = [];
  for (const member of members) {
    const property = checker.getPropertyOfType(member, "type");
    const literal = property === undefined ? undefined : checker.getTypeOfSymbol(property);
    if (literal === undefined || !literal.isStringLiteralType()) {
      diagnostics.push({
        file: "src/protocol.ts",
        line: lineOfNode(alias),
        message: `a member of ${name} has no string-literal "type"`,
      });
      continue;
    }
    if (!values.includes(String(literal.value))) values.push(String(literal.value));
  }
  return values;
}
