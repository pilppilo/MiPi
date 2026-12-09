/**
 * What `extract` (`scripts/ts-extract.ts`) reads from the source, as plain types and one formatter. Nothing here loads
 * the TypeScript compiler, so the map and the checks (`scripts/arch.ts`, `boundaries.ts`, `ledger.ts`) stay pure and
 * only `ts-extract.ts` starts `tsgo`.
 */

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
  /**
   * Identifier names, string, template and regular-expression literal text outside comments, with their lines, for
   * the provider-name check.
   */
  readonly words: readonly { readonly value: string; readonly line: number }[];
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
