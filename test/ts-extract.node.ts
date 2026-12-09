/**
 * The TypeScript extractor (`scripts/ts-extract.ts`, MIPI-121): what it reads from made-up files, what it refuses with
 * `file:line`, and a check on the real repo. Node only (`node --test`): it starts the native `tsgo` binary.
 */
import { deepEqual, equal } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import { ledgerProblems, parseLedger } from "../scripts/ledger.ts";
import {
  extract,
  extractRepo,
  formatDiagnostic,
  overlayFileSystem,
  type SourceFile,
} from "../scripts/ts-extract.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MARKER = "pi-ledger";

const read = (files: Record<string, string>) =>
  extract(Object.entries(files).map(([path, text]): SourceFile => ({ path, text })));

describe("imports", () => {
  test("reads re-exports and import() with their targets, and whether type stripping removes them", () => {
    const extraction = read({
      "src/a.ts": [
        'export * from "./b.ts";',
        'export { b as c } from "./b.ts";',
        'export type { B } from "./b.ts";',
        'import { type B as D, b } from "./b.ts";',
        'const lazy = await import("./c.ts");',
        'type E = import("./c.ts").C;',
        'import { x } from "@scope/pkg/deep";',
      ].join("\n"),
      "src/b.ts": "export const b = 1;\nexport type B = 1;",
      "src/c.ts": "export type C = 1;",
    });
    deepEqual(extraction.diagnostics, []);
    deepEqual(
      extraction.files
        .get("src/a.ts")!
        .imports.map((ref) => [ref.line, ref.form, ref.typeOnly, ref.target]),
      [
        [1, "static", false, { kind: "file", path: "src/b.ts" }],
        [2, "static", false, { kind: "file", path: "src/b.ts" }],
        [3, "static", true, { kind: "file", path: "src/b.ts" }],
        [4, "static", false, { kind: "file", path: "src/b.ts" }],
        [5, "dynamic", false, { kind: "file", path: "src/c.ts" }],
        [6, "type", true, { kind: "file", path: "src/c.ts" }],
        [7, "static", false, { kind: "package", name: "@scope/pkg" }],
      ],
    );
  });

  test("fails loudly on import() of an expression and on a path that doesn't resolve", () => {
    const extraction = read({
      "src/a.ts":
        'const name = "./b.ts";\nawait import(name);\nimport { gone } from "./gone.ts";\nimport "./styles.css";',
    });
    deepEqual(extraction.diagnostics.map(formatDiagnostic), [
      "src/a.ts:2: import() of something that isn't a string literal: the import graph can't follow it",
      'src/a.ts:3: "./gone.ts" doesn\'t resolve to a file TypeScript can read',
    ]);
    // A stylesheet is an asset, not a missing module.
    deepEqual(extraction.files.get("src/a.ts")!.imports.at(-1)!.target, {
      kind: "asset",
      path: "src/styles.css",
    });
  });
});

describe("comments and look-alikes", () => {
  const extraction = read({
    "src/a.ts": [
      "#!/usr/bin/env node",
      "// A line comment first.",
      "/**",
      " * The file.",
      " *",
      " * Second paragraph.",
      " */",
      `const s = "${MARKER} L99";`,
      `const t = \`${MARKER} L98 \${s}\`;`,
      `const u = 'case "prompt.submit":';`,
      `const v = '{ redirect: "error" }';`,
      `// ${MARKER} L1: a line comment`,
      `const w = 1; /* ${MARKER} L2 and ${MARKER} L3 */`,
      "switch (s) {",
      '  case "prompt.submit":',
      "    break;",
      "  case KIND:",
      "    break;",
      "}",
      'const KIND = "usage.read";',
    ].join("\n"),
  });
  const facts = extraction.files.get("src/a.ts")!;

  test("reads the leading doc comment", () => {
    equal(facts.doc, "The file.\n\nSecond paragraph.");
    equal(read({ "src/b.ts": "import x;\n/** Later. */" }).files.get("src/b.ts")!.doc, "");
  });

  test("reads ledger markers only from comments, with their line", () => {
    deepEqual(
      facts.markers.map((marker) => [marker.id, marker.line]),
      [
        ["L1", 12],
        ["L2", 13],
        ["L3", 13],
      ],
    );
  });

  test("reads case labels and redirect only from code, constants through the checker", () => {
    deepEqual(facts.cases, [
      { value: "prompt.submit", line: 15 },
      { value: "usage.read", line: 17 },
    ]);
    deepEqual(facts.redirectError, []);
  });
});

describe("registrations and lists", () => {
  const extraction = read({
    "src/agent/pi/durable.ts":
      "export type ToolRegistration = { readonly name: string; readonly label?: string };",
    "src/extensions/builtin/memory/names.ts": 'export const REMEMBER_TOOL_NAME = "remember";',
    "src/extensions/builtin/memory/index.ts": [
      'import type { ToolRegistration } from "../../../agent/pi/durable.ts";',
      'import { REMEMBER_TOOL_NAME } from "./names.ts";',
      "export const rememberTool: ToolRegistration = { name: REMEMBER_TOOL_NAME };",
      'const definition = { name: "web_fetch" as const };',
      "export function fetchTool(): ToolRegistration {",
      '  return { ...definition, label: "Web" };',
      "}",
      "export const tools: ToolRegistration[] = [{ name: `forget` }];",
      "export const memoryExtension = { tools: [rememberTool] };",
      // Not a registration: a plain object with a name.
      'export const person = { name: "schedule" };',
    ].join("\n"),
    "src/extensions/builtin/reminders/index.ts": "export const remindersExtension = {};",
    "src/extensions/core-set.ts":
      'import { memoryExtension } from "./builtin/memory/index.ts";\nexport const CORE_SET = [memoryExtension];',
    "src/extensions/builtins.ts": [
      'import { CORE_SET } from "./core-set.ts";',
      'import { remindersExtension as reminders } from "./builtin/reminders/index.ts";',
      "export const BUILT_IN_EXTENSIONS = [...CORE_SET, reminders];",
    ].join("\n"),
  });

  test("finds every ToolRegistration by the literal type of its name, through constants and spreads", () => {
    deepEqual(extraction.diagnostics, []);
    deepEqual(
      extraction.tools.map((tool) => [tool.name, tool.file, tool.line]),
      [
        ["forget", "src/extensions/builtin/memory/index.ts", 8],
        ["remember", "src/extensions/builtin/memory/index.ts", 3],
        ["web_fetch", "src/extensions/builtin/memory/index.ts", 4],
      ],
    );
  });

  test("follows list items, spreads and renamed imports to their folders", () => {
    deepEqual(
      extraction.builtInExtensions.map((item) => [item.symbol, item.folder]),
      [
        ["memoryExtension", "src/extensions/builtin/memory"],
        ["remindersExtension", "src/extensions/builtin/reminders"],
      ],
    );
  });

  test("fails loudly on a tool whose name isn't a constant", () => {
    const broken = read({
      "src/agent/pi/durable.ts": "export type ToolRegistration = { readonly name: string };",
      "src/agent/tools.ts":
        'import type { ToolRegistration } from "./pi/durable.ts";\nconst n: string = "x";\nexport const t: ToolRegistration = { name: n };',
    });
    deepEqual(broken.diagnostics.map(formatDiagnostic), [
      "src/agent/tools.ts:3: a ToolRegistration whose name isn't a string constant: the tool can't be listed",
    ]);
  });
});

describe("MipiAgent and the wire unions", () => {
  const extraction = read({
    "src/agent/agent-do.ts": [
      "export class MipiAgent {",
      "  async relayAdmit(key: string) {}",
      "  private hidden() {}",
      "  #secret() {}",
      "  override async fetch() {}",
      "}",
    ].join("\n"),
    "src/worker/relay.ts": [
      "export interface RelayAgent { relayAdmit(key: string): Promise<void> }",
      "export const go = (agent: () => RelayAgent) => agent().relayAdmit('k');",
      "const other = { fetch() {} };",
      "other.fetch();",
    ].join("\n"),
    "src/protocol.ts": [
      'type Result = { readonly type: "command.result" };',
      "export type ServerEvent =",
      '  | { readonly type: "options.updated" }',
      "  | Result;",
    ].join("\n"),
  });

  test("lists non-private methods and the Worker calls that reach them", () => {
    deepEqual(
      extraction.agentMethods.map((method) => [method.name, method.line, method.calledFrom]),
      [
        ["relayAdmit", 2, ["src/worker/relay.ts"]],
        ["fetch", 5, []],
      ],
    );
  });

  test("reads union members through named types, in source order", () => {
    deepEqual(extraction.serverEvents, ["options.updated", "command.result"]);
  });
});

describe("review fixes (PR 113)", () => {
  test("finds comments before a closing brace, bracket or paren, in an empty block, and after a keyword", () => {
    const facts = read({
      "src/a.ts": [
        "try {",
        "  f();",
        "} catch {",
        `  // ${MARKER} L1: swallowed`,
        "}",
        "function g() {",
        "  f();",
        `  // ${MARKER} L2: trailing`,
        "}",
        "const a = [",
        "  1,",
        `  // ${MARKER} L3`,
        "];",
        `f(/* ${MARKER} L4 */);`,
        `if /* ${MARKER} L5 */ (a) {}`,
      ].join("\n"),
    }).files.get("src/a.ts")!;
    deepEqual(
      facts.markers.map((marker) => [marker.id, marker.line]),
      [
        ["L1", 4],
        ["L2", 8],
        ["L3", 12],
        ["L4", 14],
        ["L5", 15],
      ],
    );
  });

  test("never reads a comment out of a regular expression, a template or JSX text", () => {
    const ts = read({
      "src/a.ts": [
        "const r = /[/*]/;",
        `const t = \`a \${/* ${MARKER} L1 */ 1} // ${MARKER} L9 \${2} b\`;`,
        "const d = 4 / 2; // closes nothing",
      ].join("\n"),
    }).files.get("src/a.ts")!;
    deepEqual(
      ts.markers.map((marker) => marker.id),
      ["L1"],
    );
    const tsx = read({
      "src/b.tsx": `const e = <a href="//x">http://x // ${MARKER} L9 {/* ${MARKER} L2 */}</a>;\n`,
    }).files.get("src/b.tsx")!;
    deepEqual(
      tsx.markers.map((marker) => marker.id),
      ["L2"],
    );
  });

  test("an empty /**/ is not a doc comment", () => {
    equal(read({ "src/a.ts": "/**/\nexport {};" }).files.get("src/a.ts")!.doc, "");
  });

  test("the overlay stops at the drive or filesystem root and merges a folder that exists on disk", (t) => {
    const disk = mkdtempSync(join(tmpdir(), "mipi-overlay-"));
    t.after(() => rmSync(disk, { recursive: true, force: true }));
    writeFileSync(join(disk, "on-disk.ts"), "export {};\n");
    const root = disk.split("\\").join("/");
    const fs = overlayFileSystem(
      new Map([
        [`${root}/virtual.ts`, "export {};"],
        ["C:/__fixture__/src/a.ts", "export {};"],
      ]),
    );
    equal(fs.directoryExists!("."), undefined);
    equal(fs.directoryExists!("C:/__fixture__/src"), true);
    equal(fs.realpath!("."), undefined);
    deepEqual(fs.getAccessibleEntries!(root)?.files, ["on-disk.ts", "virtual.ts"]);
    // An overlay folder whose path is a file on disk lists the overlay alone, and never throws ENOTDIR.
    const clash = overlayFileSystem(new Map([[`${root}/on-disk.ts/inner.ts`, "export {};"]]));
    deepEqual(clash.getAccessibleEntries!(`${root}/on-disk.ts`)?.files, ["inner.ts"]);
    // Windows asks for any spelling of a path; elsewhere case matters.
    equal(
      fs.readFile!("c:/__FIXTURE__/src/a.ts"),
      process.platform === "win32" ? "export {};" : undefined,
    );
  });

  test("reads a spread name that only a type declares, and refuses one that isn't a constant", () => {
    const extraction = read({
      "src/agent/pi/durable.ts": "export type ToolRegistration = { readonly name: string };",
      "src/agent/tools.ts": [
        'import type { ToolRegistration } from "./pi/durable.ts";',
        'declare const typed: { readonly name: "typed" };',
        "export const a: ToolRegistration = { ...typed };",
        "declare const loose: { readonly name: string };",
        "export const b: ToolRegistration = { ...loose };",
      ].join("\n"),
    });
    deepEqual(
      extraction.tools.map((tool) => [tool.name, tool.file, tool.line]),
      [["typed", "src/agent/tools.ts", 2]],
    );
    deepEqual(extraction.diagnostics.map(formatDiagnostic), [
      "src/agent/tools.ts:4: a ToolRegistration whose name isn't a string constant: the tool can't be listed",
    ]);
  });

  test("reads a name from a spread with shorthand or a string key, and lets a later spread override it", () => {
    const extraction = read({
      "src/agent/pi/durable.ts": "export type ToolRegistration = { readonly name: string };",
      "src/agent/tools.ts": [
        'import type { ToolRegistration } from "./pi/durable.ts";',
        'const name = "short" as const;',
        "const def = { name };",
        "export const a: ToolRegistration = { ...def };",
        'export const b: ToolRegistration = { "name": "quoted" };',
        'const later = { name: "later" as const };',
        'export const c: ToolRegistration = { name: "early", ...later };',
        'export const d: ToolRegistration = { ...later, name: "own" };',
      ].join("\n"),
    });
    deepEqual(extraction.diagnostics, []);
    deepEqual(
      extraction.tools.map((tool) => [tool.name, tool.line]),
      [
        ["later", 6],
        ["own", 8],
        ["quoted", 5],
        ["short", 3],
      ],
    );
  });

  test("follows list items through assertions, and names a nested registration by its extension folder", () => {
    const extraction = read({
      "src/extensions/builtin/memory/sub/registration.ts": "export const memoryExtension = {};",
      "src/extensions/builtin/memory/index.ts":
        'export { memoryExtension } from "./sub/registration.ts";',
      "src/extensions/builtin/reminders/index.ts": "export const remindersExtension = {};",
      "src/extensions/core-set.ts":
        'import { memoryExtension } from "./builtin/memory/index.ts";\nexport const CORE_SET = [memoryExtension];',
      "src/extensions/builtins.ts": [
        'import { CORE_SET } from "./core-set.ts";',
        'import { remindersExtension } from "./builtin/reminders/index.ts";',
        "type X = object;",
        "export const BUILT_IN_EXTENSIONS = [...(CORE_SET as const), remindersExtension as X] satisfies X[];",
      ].join("\n"),
    });
    deepEqual(extraction.diagnostics, []);
    deepEqual(
      extraction.builtInExtensions.map((item) => item.folder),
      ["src/extensions/builtin/memory", "src/extensions/builtin/reminders"],
    );
  });

  test("reads routes from constant case labels, cases in source order, assets with digits or a query; names a wrapped import()", () => {
    const extraction = read({
      "src/worker/index.ts": [
        'const HEALTH = "GET /api/health";',
        'switch (route) { case HEALTH: case "GET /api/unlock": }',
        'import font from "./font.woff2";',
        'import raw from "./styles.css?raw";',
        'const lazy = await import(("./b.ts"));',
      ].join("\n"),
      "src/worker/b.ts": "export {};",
    });
    deepEqual(extraction.diagnostics.map(formatDiagnostic), [
      `src/worker/index.ts:5: import() of a wrapped string: TypeScript doesn't resolve it; write import("./b.ts")`,
    ]);
    const facts = extraction.files.get("src/worker/index.ts")!;
    deepEqual(facts.routes, ["GET /api/health", "GET /api/unlock"]);
    deepEqual(
      facts.cases.map((c) => c.value),
      ["GET /api/health", "GET /api/unlock"],
    );
    deepEqual(
      facts.imports.map((ref) => ref.target),
      [
        { kind: "asset", path: "src/worker/font.woff2" },
        { kind: "asset", path: "src/worker/styles.css" },
      ],
    );
  });

  test("with the Workers types, counts stub, optional-chained and type-alias port calls, and nothing else", () => {
    const extraction = read({
      "src/types.d.ts":
        "type DurableObjectStub<T> = { fetch(request: unknown): Promise<unknown> } & T;",
      "src/agent/agent-do.ts": [
        "export class MipiAgent {",
        "  async relayAdmit(key: string) {}",
        "  async fetch(request: unknown) { return 1; }",
        "  static make() {}",
        "  protected guarded() {}",
        "}",
      ].join("\n"),
      "src/worker/index.ts": [
        'import type { MipiAgent } from "../agent/agent-do.ts";',
        "export type RelayPort = { relayAdmit(key: string): Promise<void> };",
        "declare const stub: DurableObjectStub<MipiAgent> | undefined;",
        "declare const port: RelayPort;",
        "declare const loose: any;",
        "const value = { fetch(request: unknown) {} };",
        "stub?.fetch(1);",
        "port.relayAdmit('k');",
        "loose.relayAdmit('k');",
        "value.fetch(1);",
      ].join("\n"),
    });
    deepEqual(
      extraction.agentMethods.map((method) => [method.name, method.calledFrom.length]),
      [
        ["relayAdmit", 1],
        ["fetch", 1],
      ],
    );
  });
});

describe("the real repo", () => {
  const extraction = extractRepo(ROOT);

  test("reads every file without a diagnostic", () => {
    deepEqual(extraction.diagnostics.map(formatDiagnostic), []);
  });

  test("finds a ToolRegistration for every tool a profile offers", () => {
    const registered = new Set(extraction.tools.map((tool) => tool.name));
    const offered = Object.values(PROFILE_TABLE).flatMap((profile) => [
      ...profile.tools,
      ...(profile.botTools ?? []),
    ]);
    deepEqual(
      [...new Set(offered)].filter((name) => !registered.has(name)),
      [],
    );
  });

  test("agrees with the ledger: every open pi-ledger comment names an open entry", () => {
    const entries = parseLedger(
      readFileSync(new URL("../docs/pi-durable-ledger.md", import.meta.url), "utf8"),
    );
    const markers = [...extraction.files.values()].flatMap((file) => file.markers);
    deepEqual(ledgerProblems(entries, markers), []);
  });
});
