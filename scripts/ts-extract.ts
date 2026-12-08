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
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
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
  isImportTypeNode,
  isLiteralTypeNode,
  isMethodDeclaration,
  isNoSubstitutionTemplateLiteral,
  isObjectLiteralExpression,
  isPrivateIdentifier,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadElement,
  isStringLiteral,
  isTemplateExpression,
  isTypeAliasDeclaration,
  isUnionTypeNode,
  isVariableDeclaration,
  skipOuterExpressions,
} from "typescript/unstable/ast/is";
import { getLeadingCommentRanges, getTrailingCommentRanges } from "typescript/unstable/ast/scanner";
import type { FileSystem } from "typescript/unstable/fs";
import {
  API,
  type Checker,
  type Project,
  type Symbol as TsSymbol,
  type Type,
} from "typescript/unstable/sync";

/** One source file: its path from the repo root (`/` separators) and its text. */
export type SourceFile = { readonly path: string; readonly text: string };

/** Something the extractor could not read, at `file:line`. */
export interface Diagnostic {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export const formatDiagnostic = (diagnostic: Diagnostic): string =>
  `${diagnostic.file}:${diagnostic.line}: ${diagnostic.message}`;

/** Where an import leads: a repo file, a package (by name), or a file the compiler doesn't read (a stylesheet). */
export type ImportTarget =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "package"; readonly name: string }
  | { readonly kind: "asset"; readonly path: string };

export interface ImportRef {
  readonly specifier: string;
  readonly line: number;
  /** `import`/`export … from`, a dynamic `import("…")`, or an `import("…").Type` in a type. */
  readonly form: "static" | "dynamic" | "type";
  /**
   * True when Node's type stripping removes it: `import type …`, `export type … from`, `import("…").Type`. An inline
   * `{ type X }` still loads its module, so it is not type-only.
   */
  readonly typeOnly: boolean;
  readonly target: ImportTarget;
}

/** A `pi-ledger L<n>` comment in the code. */
export interface LedgerMarker {
  readonly id: string;
  readonly file: string;
  readonly line: number;
}

export interface Place {
  readonly file: string;
  readonly line: number;
}

/** What one file holds, read from its syntax tree and comments. */
export interface FileFacts {
  readonly path: string;
  readonly lines: number;
  /** The leading doc comment (`/** … *\/` before any code), as plain paragraphs. */
  readonly doc: string;
  readonly imports: readonly ImportRef[];
  readonly markers: readonly LedgerMarker[];
  /** Lines of object properties `redirect: "error"` (through parentheses, `as` and `satisfies`). */
  readonly redirectError: readonly number[];
  /** Identifier names, string literals and template text outside comments, for the provider-name check. */
  readonly words: readonly string[];
  /** String literals (and templates without substitutions), with their lines. */
  readonly literals: readonly { readonly value: string; readonly line: number }[];
  /** `case` labels whose value is a string, with their lines. */
  readonly cases: readonly { readonly value: string; readonly line: number }[];
  /** String and template literals that start with `/api`, or `case "GET /api…"` labels. */
  readonly routes: readonly string[];
}

export interface ToolDefinition {
  readonly name: string;
  readonly file: string;
  readonly line: number;
}

export interface ListedItem {
  /** The exported name in the list (`memoryExtension`). */
  readonly symbol: string;
  /** The folder of the file that declares it (`src/extensions/builtin/memory`). */
  readonly folder: string;
}

export interface AgentMethodFacts {
  readonly name: string;
  readonly line: number;
  /** Worker files (`src/worker/`) that call it. */
  readonly calledFrom: readonly string[];
}

export interface Extraction {
  readonly files: ReadonlyMap<string, FileFacts>;
  readonly diagnostics: readonly Diagnostic[];
  readonly doors: readonly ListedItem[];
  readonly builtInExtensions: readonly ListedItem[];
  readonly optionalExtensions: readonly ListedItem[];
  /** Every object a `ToolRegistration` is built from, by the `name` it registers. */
  readonly tools: readonly ToolDefinition[];
  /** `MipiAgent`'s methods (`src/agent/agent-do.ts`), in source order, without `#private` and `private` ones. */
  readonly agentMethods: readonly AgentMethodFacts[];
  /** The `type` of each member of `ClientCommand` and `ServerEvent` (`src/protocol.ts`), in source order. */
  readonly clientCommands: readonly string[];
  readonly serverEvents: readonly string[];
}

export interface ExtractOptions {
  /**
   * The directory the paths are relative to. On the real repo, the checkout: its `tsconfig.json` and `node_modules`
   * are read from disk. Fixtures leave it out and get a root that doesn't exist, with strict defaults.
   */
  readonly root?: string;
}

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

/**
 * The files laid over the disk: `readFile`, `fileExists`, `directoryExists` and listings answer from `overlay` first
 * and fall back to the real filesystem (`undefined`) for everything else.
 */
function overlayFileSystem(overlay: ReadonlyMap<string, string>): FileSystem {
  const directories = new Map<string, Set<string>>();
  const files = new Map<string, Set<string>>();
  for (const path of overlay.keys()) {
    let child = path;
    let parent = posix.dirname(path);
    files.set(parent, (files.get(parent) ?? new Set()).add(posix.basename(path)));
    while (parent !== child) {
      child = parent;
      parent = posix.dirname(child);
      if (child === parent) break;
      directories.set(parent, (directories.get(parent) ?? new Set()).add(posix.basename(child)));
    }
  }
  const isDirectory = (path: string): boolean => files.has(path) || directories.has(path);
  return {
    readFile: (path) => overlay.get(path),
    fileExists: (path) => (overlay.has(path) ? true : undefined),
    directoryExists: (path) => (isDirectory(path) ? true : undefined),
    getAccessibleEntries: (path) => {
      if (!isDirectory(path) || existsSync(path)) return undefined;
      return {
        files: [...(files.get(path) ?? [])].sort(byString),
        directories: [...(directories.get(path) ?? [])].sort(byString),
      };
    },
    realpath: (path) => (overlay.has(path) || isDirectory(path) ? path : undefined),
  };
}

/** The leading doc comment of a file: the first `/** … *\/` with only line comments before it. */
function docOf(text: string): string {
  for (const range of getLeadingCommentRanges(text, 0) ?? []) {
    const comment = text.slice(range.pos, range.end);
    if (range.kind === SyntaxKind.SingleLineCommentTrivia) continue;
    if (!comment.startsWith("/**")) return "";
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

/** Every comment in the file, from the scanner's trivia before and after each node, each once. */
function commentsOf(sourceFile: TsSourceFile): { pos: number; end: number }[] {
  const text = sourceFile.text;
  const seen = new Map<number, number>();
  const add = (ranges: readonly { pos: number; end: number }[] | undefined): void => {
    for (const range of ranges ?? []) seen.set(range.pos, range.end);
  };
  const visit = (node: Node): void => {
    add(getLeadingCommentRanges(text, node.pos));
    add(getTrailingCommentRanges(text, node.end));
    node.forEachChild(visit, (nodes) => {
      for (const child of nodes) visit(child);
      return undefined;
    });
  };
  visit(sourceFile);
  add(getLeadingCommentRanges(text, sourceFile.endOfFileToken.pos));
  return [...seen].sort((a, b) => a[0] - b[0]).map(([pos, end]) => ({ pos, end }));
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
  const fold = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);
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
      files: sorted.map((file) => absolute(file.path)),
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
  const workerCalls: { file: string; call: CallExpression; name: string; nameNode: Node }[] = [];

  for (const [path, sourceFile] of parsed) {
    const lineOf = lineIn(sourceFile);
    const redirectError: number[] = [];
    const words: string[] = [];
    const cases: { value: string; line: number }[] = [];
    const literals: { value: string; line: number }[] = [];
    const routes = new Set<string>();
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
        const argument = node.arguments[0];
        if (argument !== undefined && isStringy(argument)) {
          pending.push({
            file: path,
            specifier: argument.text,
            line: lineOf(argument.getStart()),
            form: "dynamic",
            typeOnly: false,
            node: argument,
          });
        } else {
          diagnostics.push({
            file: path,
            line: lineOf(node.getStart()),
            message:
              "import() of something that isn't a string literal: the import graph can't follow it",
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
        let name: Node | undefined;
        let spreads = false;
        for (const property of node.properties) {
          if (
            isPropertyAssignment(property) &&
            isIdentifier(property.name) &&
            property.name.text === "name"
          )
            name = property.initializer;
          else if (
            isShorthandPropertyAssignment(property) &&
            isIdentifier(property.name) &&
            property.name.text === "name"
          )
            name = property.name;
          else if (property.kind === SyntaxKind.SpreadAssignment) spreads = true;
        }
        if (name !== undefined || spreads)
          objectLiterals.push({
            file: path,
            object: node,
            ...(name === undefined ? {} : { name }),
          });
      }
      if (isIdentifier(node) || isPrivateIdentifier(node)) words.push(node.text);
      if (isStringy(node)) {
        words.push(node.text);
        literals.push({ value: node.text, line: lineOf(node.getStart()) });
      }
      if (isTemplateExpression(node)) {
        words.push(node.head.text, ...node.templateSpans.map((span) => span.literal.text));
      }
      if (isCaseClause(node)) {
        const value = skipOuterExpressions(node.expression);
        if (isStringy(value)) {
          cases.push({ value: value.text, line: lineOf(node.getStart()) });
          if (/^(GET|POST|PUT|PATCH|DELETE) \/api/.test(value.text)) routes.add(value.text);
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
      cases,
      routes: [...routes].sort(byString),
    });
  }

  // Case labels that aren't plain strings (a constant, `Kind.X`): the checker gives their literal type.
  if (caseExpressions.length > 0) {
    const types = checker.getTypeAtLocation(caseExpressions.map((entry) => entry.node));
    caseExpressions.forEach((entry, index) => {
      const type = types[index];
      if (type !== undefined && type.isStringLiteralType()) {
        const facts = partial.get(entry.file)!;
        (facts.cases as { value: string; line: number }[]).push({
          value: String(type.value),
          line: lineOfNode(entry.node),
        });
      }
    });
    for (const facts of partial.values())
      (facts.cases as { value: string; line: number }[]).sort((a, b) => a.line - b.line);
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
      const normalized = normalize(join(dirname(entry.file), entry.specifier))
        .split("\\")
        .join("/");
      if (path !== undefined && known.has(path)) target = { kind: "file", path };
      // A stylesheet or image: no source file, or only an ambient `declare module "*.css"` (vite/client) answers it.
      else if (
        !TS_FILE.test(normalized) &&
        /\.[a-z]+$/i.test(normalized) &&
        !/\.(js|jsx|mjs|cjs)$/.test(normalized)
      )
        target = { kind: "asset", path: normalized };
      else if (path !== undefined) target = { kind: "file", path };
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
  for (const entry of registrations) {
    if (entry.name !== undefined) {
      nameNodes.push({ file: entry.file, node: entry.name });
      continue;
    }
    const type = checker.getTypeAtLocation(entry.object);
    const property = type === undefined ? undefined : checker.getPropertyOfType(type, "name");
    const declaration = property?.valueDeclaration?.resolve();
    if (declaration !== undefined && isPropertyAssignment(declaration)) {
      nameNodes.push({ file: pathOfNode(declaration), node: declaration.initializer });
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
    const tool = { name: String(type.value), file: entry.file, line: lineOfNode(entry.node) };
    if (!tools.some((t) => t.name === tool.name && t.file === tool.file && t.line === tool.line))
      tools.push(tool);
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
    if (member.modifiers?.some((modifier) => modifier.kind === SyntaxKind.PrivateKeyword)) continue;
    const name = member.name.text;
    if (methods.some((method) => method.name === name)) continue;
    methods.push({ name, line: lineOfNode(member.name), node: member });
  }
  // A Worker call reaches MipiAgent when the checker says so: the method is MipiAgent's own (an RPC stub keeps its
  // declaration), the receiver is a `DurableObjectStub<MipiAgent>` (its `fetch`), or the method is declared on an
  // interface MipiAgent satisfies (a port like `RelayAgent`). A fixture without stub types falls back to the name.
  const agentType =
    agentClass?.name === undefined ? undefined : checker.getTypeAtLocation(agentClass.name);
  const named = workerCalls.filter((call) => methods.some((method) => method.name === call.name));
  const callSymbols =
    named.length === 0 ? [] : checker.getSymbolAtLocation(named.map((c) => c.nameNode));
  const callers = new Map<string, Set<string>>();
  named.forEach((call, index) => {
    const symbol = callSymbols[index];
    if (reachesAgent(checker, call.call, symbol, agentType, relativeOf))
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

function reachesAgent(
  checker: Checker,
  call: CallExpression,
  symbol: TsSymbol | undefined,
  agentType: Type | undefined,
  relativeOf: (path: string) => string | undefined,
): boolean {
  if (symbol === undefined || symbol.declarations.length === 0) return true;
  if (
    symbol.declarations.some(
      (declaration) => relativeOf(declaration.path) === "src/agent/agent-do.ts",
    )
  )
    return true;
  if (agentType === undefined || !isPropertyAccessExpression(call.expression)) return false;
  const receiver = checker.getTypeAtLocation(call.expression.expression);
  if (receiver === undefined) return false;
  const stubOf = (type: Type): boolean =>
    type.getAliasSymbol()?.name === "DurableObjectStub" &&
    type.getAliasTypeArguments().some((argument) => argument.getSymbol()?.name === "MipiAgent");
  if (stubOf(receiver)) return true;
  const owner = symbol.getParent();
  if (owner === undefined || (owner.flags & SYMBOL_INTERFACE) === 0) return false;
  return checker.isTypeAssignableTo(agentType, checker.getDeclaredTypeOfSymbol(owner));
}

/** SymbolFlags.Interface. */
const SYMBOL_INTERFACE = 64;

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
    const expression = isSpreadElement(element) ? element.expression : element;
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
    items.push({ symbol: symbol.name, folder: posix.dirname(pathOfNode(target)) });
  }
  return items;
}

/** The symbol an expression names, through imports and re-exports. */
function resolved(checker: Checker, expression: Expression): TsSymbol | undefined {
  const symbol = checker.getSymbolAtLocation(expression);
  if (symbol === undefined) return undefined;
  // SymbolFlags.Alias: an import or re-export, followed to what it names.
  const aliased = (symbol.flags & 2097152) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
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
