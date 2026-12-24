/**
 * The boundary checks (`scripts/boundaries.ts`) on files read by the TypeScript compiler (`scripts/ts-extract.ts`).
 * Node only (`node --test`): the extractor starts the native `tsgo` binary, which workerd can't.
 */
import { deepEqual, equal, match } from "node:assert/strict";
import { describe, test } from "node:test";
import {
  boundaryProblems,
  coreProviderProblems,
  extensionOf,
  permissionProblems,
  redirectErrorProblems,
  sessionCoreProblems,
  standaloneProblems,
} from "../scripts/boundaries.ts";
import { extract, type SourceFile } from "../scripts/ts-extract.ts";

const facts = (files: readonly SourceFile[]) => [...extract(files).files.values()];
const pairs = (problems: readonly { file: string; specifier: string }[]) =>
  problems.map(({ file, specifier }) => [file, specifier]);

describe("extension boundaries", () => {
  test("knows which extension a file belongs to", () => {
    equal(extensionOf("src/extensions/builtin/memory/tools.ts"), "src/extensions/builtin/memory");
    equal(
      extensionOf("src/extensions/optional/opencode-go/index.ts"),
      "src/extensions/optional/opencode-go",
    );
    equal(extensionOf("src/extensions/builtin/memory"), "src/extensions/builtin/memory");
    equal(extensionOf("src/extensions/builtins.ts"), undefined);
    equal(extensionOf("src/agent/harness.ts"), undefined);
  });

  test("allows core, lib and an extension's own files", () => {
    deepEqual(
      boundaryProblems(
        facts([
          {
            path: "src/extensions/builtin/memory/index.ts",
            text: 'import { x } from "../../../agent/untrusted.ts";\nimport { y } from "./tools.ts";\nimport { z } from "../../../lib/fence.ts";',
          },
          { path: "src/extensions/builtin/memory/tools.ts", text: "export const y = 1;" },
          { path: "src/agent/untrusted.ts", text: "export const x = 1;" },
          { path: "src/lib/fence.ts", text: "export const z = 1;" },
        ]),
      ),
      [],
    );
  });

  test("refuses an import from one extension into another, into the lists, by re-export or import()", () => {
    const problems = boundaryProblems(
      facts([
        {
          path: "src/extensions/builtin/web-fetch/index.ts",
          text: 'import { MemoryDoc } from "../memory/memory.ts";\nimport { BUILT_IN_EXTENSIONS } from "../../builtins.ts";',
        },
        {
          path: "src/extensions/optional/opencode-go/index.ts",
          text: 'import type { A } from "../../builtin/memory/index.ts";\nexport * from "../../builtin/memory/memory.ts";',
        },
        {
          path: "src/extensions/builtin/reminders/index.ts",
          text: 'export { MemoryDoc as Doc } from "../memory/memory.ts";\nconst m = await import("../memory/index.ts");',
        },
        { path: "src/extensions/builtin/memory/memory.ts", text: "export const MemoryDoc = 1;" },
        { path: "src/extensions/builtin/memory/index.ts", text: "export type A = 1;" },
        { path: "src/extensions/builtins.ts", text: "export const BUILT_IN_EXTENSIONS = [];" },
      ]),
    );
    deepEqual(pairs(problems), [
      ["src/extensions/builtin/reminders/index.ts", "../memory/memory.ts"],
      ["src/extensions/builtin/reminders/index.ts", "../memory/index.ts"],
      ["src/extensions/builtin/web-fetch/index.ts", "../memory/memory.ts"],
      ["src/extensions/builtin/web-fetch/index.ts", "../../builtins.ts"],
      ["src/extensions/optional/opencode-go/index.ts", "../../builtin/memory/index.ts"],
      ["src/extensions/optional/opencode-go/index.ts", "../../builtin/memory/memory.ts"],
    ]);
    equal(problems[0]!.line, 1);
  });

  test("ignores imports shown in comments and strings", () => {
    deepEqual(
      boundaryProblems(
        facts([
          {
            path: "src/extensions/builtin/memory/index.ts",
            text: [
              '/** e.g. import { x } from "../other/foo.ts"; */',
              '// import { y } from "../web-fetch/y.ts";',
              "const s = 'import { z } from \"../web-fetch/z.ts\"';",
              'const t = `export * from "../web-fetch/t.ts"`;',
            ].join("\n"),
          },
        ]),
      ),
      [],
    );
  });
});

describe("standalone scripts", () => {
  const scripts = (files: Record<string, string>) =>
    extract(Object.entries(files).map(([path, text]) => ({ path, text }))).files;

  test("count every import but those type stripping removes as loaded", () => {
    const files = scripts({
      "scripts/heartbeat.ts": [
        'import type { A } from "../src/protocol.ts";',
        'export type { B } from "../src/b.ts";',
        'import { type C } from "../src/c.ts";',
        'type D = import("../src/d.ts").D;',
        'const e = await import("../src/e.ts");',
        '// import { f } from "../src/f.ts";',
        'import { appendFile } from "node:fs/promises";',
      ].join("\n"),
      "src/protocol.ts": "export type A = 1;",
      "src/b.ts": "export type B = 1;",
      "src/c.ts": "export type C = 1;",
      "src/d.ts": "export type D = 1;",
      "src/e.ts": "export const e = 1;",
    });
    deepEqual(
      standaloneProblems(["scripts/heartbeat.ts"], files).map(({ specifier }) => specifier),
      ["../src/c.ts", "../src/e.ts"],
    );
  });

  test("let a script run without pnpm install load only node: modules and scripts/", () => {
    const base = {
      "scripts/heartbeat.ts":
        'import { a } from "./a.ts";\nimport { readFile } from "node:fs/promises";',
      "scripts/a.ts":
        'import type { DiagEvent } from "../src/protocol.ts";\nimport { b } from "./b.ts";\nexport const a = b;',
      "src/protocol.ts": "export type DiagEvent = 1;\nexport const parseDiagSnapshot = 1;",
    };
    deepEqual(
      standaloneProblems(
        ["scripts/heartbeat.ts"],
        scripts({ ...base, "scripts/b.ts": "export const b = 1;" }),
      ),
      [],
    );

    // The bug this guards (PR #51 review): one value import from `src/` reaches `@earendil-works/*`.
    const broken = scripts({
      ...base,
      "scripts/b.ts":
        'import { parseDiagSnapshot } from "../src/protocol.ts";\nimport x from "pkg";\nexport const b = 1;',
    });
    deepEqual(pairs(standaloneProblems(["scripts/heartbeat.ts"], broken)), [
      ["scripts/b.ts", "../src/protocol.ts"],
      ["scripts/b.ts", "pkg"],
    ]);
    deepEqual(
      standaloneProblems(["scripts/missing.ts"], broken).map(({ file, reason }) => [file, reason]),
      [["scripts/missing.ts", "the file can't be read"]],
    );
  });
});

// COD-245: the web session core is plain TypeScript a native shell could run.
describe("the session core boundary", () => {
  test("allows the protocol, lib and the core's own files", () => {
    deepEqual(
      sessionCoreProblems(
        facts([
          {
            path: "src/client/session/session-client.ts",
            text: 'import { x } from "../../protocol.ts";\nimport type { P } from "./platform.ts";\nimport { y } from "../../lib/markdown.ts";',
          },
          { path: "src/protocol.ts", text: "export const x = 1;" },
          { path: "src/client/session/platform.ts", text: "export type P = 1;" },
          { path: "src/lib/markdown.ts", text: "export const y = 1;" },
          // Outside the core, anything goes (lint polices the rest of the client).
          { path: "src/client/usePiSession.ts", text: 'import { useMemo } from "react";' },
        ]),
      ),
      [],
    );
  });

  test("refuses React, PartySocket and the rest of the client, type-only imports too", () => {
    const problems = sessionCoreProblems(
      facts([
        {
          path: "src/client/session/session-client.ts",
          text: [
            'import { useState } from "react";',
            'import type { Root } from "react-dom/client";',
            'import PartySocket from "partysocket";',
            'import { webPlatform } from "../platform/web.ts";',
            'import type { PiSession } from "../usePiSession.ts";',
          ].join("\n"),
        },
        { path: "src/client/platform/web.ts", text: "export const webPlatform = 1;" },
        { path: "src/client/usePiSession.ts", text: "export type PiSession = 1;" },
      ]),
    );
    deepEqual(
      problems.map(({ specifier }) => specifier),
      ["react", "react-dom/client", "partysocket", "../platform/web.ts", "../usePiSession.ts"],
    );
    match(problems[3]!.reason, /src\/client\/platform\/web\.ts/);
  });
});

describe("Worker fetch redirects (MIPI-92)", () => {
  test('refuses redirect "error" in Worker-side folders, and allows it in the browser client, comments and strings', () => {
    const files = facts([
      { path: "src/agent/a.ts", text: 'fetch(u, { redirect: "error" });' },
      { path: "src/extensions/optional/x/b.ts", text: "fetch(u, { redirect:'error' as const });" },
      { path: "src/worker/c.ts", text: "fetch(u, { redirect : (`error`) });" },
      { path: "src/lib/e.ts", text: 'fetch(u, { "redirect": "error" satisfies string });' },
      {
        path: "src/doors/d.ts",
        text: '// was redirect: "error"\nconst s = \'{ redirect: "error" }\';\nfetch(u, { redirect: "manual" });',
      },
      { path: "src/client/vault-api.ts", text: 'fetch(u, { redirect: "error" });' },
    ]);
    deepEqual(
      redirectErrorProblems(files).map((problem) => [problem.file, problem.line]),
      [
        ["src/agent/a.ts", 1],
        ["src/extensions/optional/x/b.ts", 1],
        ["src/lib/e.ts", 1],
        ["src/worker/c.ts", 1],
      ],
    );
  });
});

describe("providers at the edge (MIPI-77)", () => {
  test("refuses core code naming an optional extension, outside comments and the model seam", () => {
    const files = facts([
      { path: "src/agent/a.ts", text: 'const url = "https://api.bitwarden.com";' },
      { path: "src/agent/b.ts", text: 'readEnv("BITWARDEN_API_URL");' },
      { path: "src/agent/c.ts", text: "// such as Bitwarden\n/* or bitwarden */ const x = 1;" },
      {
        path: "src/agent/pi/models.ts",
        text: 'import "@earendil-works/pi-ai/providers/opencode-go";',
      },
      { path: "src/agent/d.ts", text: "const provider = `opencode-go`;" },
      { path: "src/agent/e.ts", text: "const bitwardenClient = 1;" },
      { path: "src/agent/f.ts", text: "const x = 1;\nconst host = /api\\.bitwarden\\.com/i;" },
      {
        path: "src/extensions/optional/bitwarden/client.ts",
        text: 'const u = "https://api.bitwarden.com";',
      },
    ]);
    deepEqual(pairs(coreProviderProblems(files, ["bitwarden", "opencode-go"])), [
      ["src/agent/a.ts", "bitwarden"],
      ["src/agent/b.ts", "bitwarden"],
      ["src/agent/d.ts", "opencode-go"],
      ["src/agent/e.ts", "bitwarden"],
      ["src/agent/f.ts", "bitwarden"],
    ]);
    deepEqual(
      coreProviderProblems(files, ["bitwarden"]).map(({ file, line }) => [file, line]),
      [
        ["src/agent/a.ts", 1],
        ["src/agent/b.ts", 1],
        ["src/agent/e.ts", 1],
        ["src/agent/f.ts", 2],
      ],
    );
  });
});

describe("features never decide permission (MIPI-198)", () => {
  const files = facts([
    {
      path: "src/extensions/optional/notes/index.ts",
      text: [
        'import { awaitApproval as wait } from "../../../agent/approvals.ts";',
        "// ApprovalSummaryDoc in a comment is fine, and so is the text below.",
        'export const text = "This needs the owner\'s approval.";',
        'export const tool = { name: "n", approval: { kind: "gate" } };',
        "export const go = wait;",
      ].join("\n"),
    },
    {
      path: "src/extensions/builtin/vault/tools.ts",
      text: 'import { awaitApproval } from "../../../agent/approvals.ts";\nexport const a = awaitApproval;',
    },
    {
      path: "src/extensions/optional/web-search/index.ts",
      text: 'export const tool = { name: "s", action: () => ({ kind: "read" }) };',
    },
    { path: "src/agent/approvals.ts", text: "export const awaitApproval = 1;" },
  ]);

  test("refuse an extension that asks the owner itself, but for the Vault, the computers and the browser", () => {
    deepEqual(
      permissionProblems(files).map(({ file, line, specifier }) => [file, line, specifier]),
      [
        ["src/extensions/optional/notes/index.ts", 4, "approval"],
        ["src/extensions/optional/notes/index.ts", 1, "awaitApproval"],
      ],
    );
  });
});
