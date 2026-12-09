/**
 * The architecture map (`scripts/arch.ts`) on made-up files read by the TypeScript compiler (`scripts/ts-extract.ts`).
 * Node only (`node --test`): the extractor starts the native `tsgo` binary, which workerd can't.
 */
import { deepEqual, doesNotMatch, equal, ok, throws } from "node:assert/strict";
import { describe, test } from "node:test";
import { areaOf, buildModel, layout, markdown, renderPage } from "../scripts/arch.ts";
import { extract } from "../scripts/ts-extract.ts";

// Markers in this file's strings are examples: only comments count (`scripts/ts-extract.ts`).
const MARKER = "pi-ledger";

const files = [
  {
    path: "src/worker/index.ts",
    text: `/** The Worker. */\nimport { x } from "../agent/agent-do.ts";\nconst r = "/api/health";\nagent().relayAdmit(1);\n`,
  },
  {
    path: "src/agent/agent-do.ts",
    text: `/**\n * The Durable Object.\n *\n * Second paragraph.\n */\nimport { DOORS } from "../doors/index.ts";\nimport { BUILT_IN_EXTENSIONS } from "../extensions/builtins.ts";\nimport { core } from "./core.ts";\nexport class MipiAgent {\n  async relayAdmit(key: string) {\n    switch (key) {\n      case "prompt.submit":\n    }\n  }\n  #secret() {}\n}\n`,
  },
  {
    path: "src/agent/core.ts",
    text: `import { h } from "./pi/durable.ts";\n// ${MARKER} L1\nexport const core = 1;\n`,
  },
  {
    path: "src/agent/pi/durable.ts",
    text: `import { Harness } from "@earendil-works/pi-durable";\nimport { core } from "../core.ts";\nexport type ToolRegistration = { readonly name: string };\n`,
  },
  {
    path: "src/doors/index.ts",
    text: `import { webDoor } from "./web/index.ts";\nexport const DOORS = [webDoor];\n`,
  },
  {
    path: "src/doors/web/index.ts",
    text: `/** The web door. */\nimport { core } from "../../agent/core.ts";\nexport const webDoor = { core };\n`,
  },
  {
    path: "src/extensions/builtins.ts",
    text: `import { memoryExtension } from "./builtin/memory/index.ts";\nexport const BUILT_IN_EXTENSIONS: readonly X[] = [\n  memoryExtension,\n];\n`,
  },
  {
    path: "src/extensions/builtin/memory/index.ts",
    text: `/** Memory. */\nimport { core } from "../../../agent/core.ts";\nimport type { ToolRegistration } from "../../../agent/pi/durable.ts";\nexport const REMEMBER_TOOL_NAME = "remember";\nexport const rememberTool: ToolRegistration = { name: REMEMBER_TOOL_NAME };\nexport const memoryExtension = { core, tools: [rememberTool] };\n`,
  },
  {
    path: "src/extensions/builtin/sneaky/index.ts",
    text: `import { webDoor } from "../../../doors/web/index.ts";\n`,
  },
  {
    path: "src/protocol.ts",
    text: `export type ClientCommand =\n  | { readonly type: "prompt.submit" }\n  | { readonly type: "usage.read" };\nexport type ServerEvent = { type: "error" };\n`,
  },
  { path: "src/client/App.tsx", text: `switch (e.type) { case "error": }\n` },
];

const ledgerMarkdown = `# Ledger\n\n## Open\n\n### L1 · A workaround\n\n- **Kind:** workaround\n\n## Closed\n\n### L2 · Gone\n\n- **Kind:** choice\n`;

const extraction = extract(files);

const model = buildModel({
  extraction,
  partial: true,
  ledgerMarkdown,
  profiles: {
    default: {
      description: "Everyday",
      tools: ["remember", "missing_tool"],
      botTools: ["list_cobots"],
    },
  },
  version: "0.0.0-test",
  piVersion: "1.0.0",
});

describe("architecture map", () => {
  test("names areas from folders", () => {
    equal(areaOf("src/agent/agent-do.ts")?.id, "root");
    equal(areaOf("src/agent/pi/models.ts")?.id, "pi");
    equal(areaOf("src/agent/answers.ts")?.id, "core");
    equal(areaOf("src/doors/telegram/channel.ts")?.id, "door:telegram");
    deepEqual(areaOf("src/extensions/optional/opencode-go/usage.ts"), {
      id: "ext:opencode-go",
      label: "opencode-go (optional)",
      kind: "extension",
    });
    equal(areaOf("src/client/session/transport.ts")?.id, "client-session");
    equal(areaOf("scripts/arch.ts"), undefined);
  });

  test("reads doc comments and protocol unions", () => {
    equal(
      extraction.files.get("src/agent/agent-do.ts")?.doc,
      "The Durable Object.\n\nSecond paragraph.",
    );
    equal(extraction.files.get("src/agent/core.ts")?.doc, "");
    deepEqual(extraction.clientCommands, ["prompt.submit", "usage.read"]);
  });

  test("reads the fixture without a diagnostic", () => {
    deepEqual(extraction.diagnostics, []);
  });

  test("refuses to map a real repo it can't fully read", () => {
    throws(
      () =>
        buildModel({
          extraction,
          ledgerMarkdown,
          profiles: { p: { description: "", tools: ["missing_tool"] } },
          version: "",
          piVersion: "",
        }),
      /profile tool "missing_tool" has no ToolRegistration/,
    );
  });

  test("counts imports between areas and flags the ones the tiers forbid", () => {
    const edge = (from: string, to: string) =>
      model.edges.find((e) => e.from === from && e.to === to);
    equal(edge("root", "core")?.count, 1);
    equal(edge("pi", "pkg:pi")?.problem, undefined);
    equal(edge("ext:sneaky", "door:web")?.problem, "an extension imports only core");
    const tiers = model.checks.find((check) => check.name.startsWith("Area imports"));
    deepEqual(
      tiers?.problems.map((problem) => problem.file),
      ["src/extensions/builtin/sneaky/index.ts"],
    );
  });

  test("lists doors, extensions, tools, Worker calls, protocol handlers and the ledger", () => {
    deepEqual(
      model.doors.map((door) => [door.name, door.doc]),
      [["web", "The web door."]],
    );
    deepEqual(
      model.extensions.map((extension) => [extension.name, extension.tier, extension.tools]),
      [["memory", "built-in", ["remember"]]],
    );
    deepEqual(
      model.tools.map((tool) => [tool.name, tool.definedIn.map((place) => place.file)]),
      [
        ["list_cobots", []],
        ["missing_tool", []],
        ["remember", ["src/extensions/builtin/memory/index.ts"]],
      ],
    );
    deepEqual(
      { paths: model.workerFiles[0]?.paths, calls: model.workerFiles[0]?.calls },
      { paths: ["/api/health"], calls: ["relayAdmit"] },
    );
    deepEqual(
      model.agentMethods.map((method) => method.name),
      ["relayAdmit"],
    );
    deepEqual(model.commands, [
      { type: "prompt.submit", handledIn: [{ file: "src/agent/agent-do.ts", line: 12 }] },
      { type: "usage.read", handledIn: [] },
    ]);
    deepEqual(
      model.events[0]?.handledIn.map((place) => place.file),
      ["src/client/App.tsx"],
    );
    deepEqual(
      model.ledger.map((entry) => [entry.id, entry.open, entry.places.map((place) => place.file)]),
      [
        ["L1", true, ["src/agent/core.ts"]],
        ["L2", false, []],
      ],
    );
  });

  test("keeps core above the Pi seam when the two import each other", () => {
    const { placed } = layout(model);
    const rank = (id: string) => placed.find((place) => place.area.id === id)!.rank;
    ok(rank("core") < rank("pi"));
    ok(rank("worker") < rank("root"));
  });

  test("renders the same page twice, with values escaped", () => {
    const options = {
      repoUrl: "https://github.com/o/r",
      branch: "main",
      architectureMarkdown: "# A\n\nSee `src/agent/core.ts` and <b>.\n",
    };
    const page = renderPage(model, options);
    equal(renderPage(model, options), page);
    equal(page.startsWith("<!DOCTYPE html>"), true);
    ok(page.includes('data-file="src/agent/core.ts"'));
    ok(page.includes("&#60;b&#62;"));
    ok(page.includes("missing_tool"));
  });

  test("renders the Markdown the docs use", () => {
    const html = markdown(
      "## Title\n\n1. One\n2. Two\n\n| A | B |\n| - | - |\n| `x` | **y** |\n",
      new Set(),
      () => "",
    );
    ok(html.includes("<h3>Title</h3>"));
    ok(html.includes("<ol><li>One</li><li>Two</li></ol>"));
    ok(html.includes("<td><code>x</code></td><td><strong>y</strong></td>"));
  });

  test("encodes repository paths and escapes complete link attributes", () => {
    const path = "src/agent/a \"' #?%&.ts";
    const encoded = "a%20%22%27%20%23%3F%25%26.ts";
    const page = renderPage(
      {
        ...model,
        files: [...model.files, { ...model.files[0]!, path }],
        ledger: [
          {
            ...model.ledger[0]!,
            places: [{ id: "L1", file: path.replace(".ts", ".tsx"), line: 12 }],
          },
        ],
      },
      {
        repoUrl: "https://github.com/o/r&name/",
        branch: "topic/links",
        architectureMarkdown: [
          "[**Guide & notes**](a&b.md)",
          "[Readme](../README.md)",
          "[Outside](../../README.md)",
          "[Nested escape](nested/../../README.md)",
          "[Absolute](//example.test/note.md)",
          "[Wrong scheme](http://example.test/note.md)",
          "[External](https://example.test/?a=1&b=2)",
        ].join("\n\n"),
      },
    );
    const blob = "https://github.com/o/r&#38;name/blob/topic/links/";
    ok(page.includes(`<a href="${blob}src/agent/${encoded}">Open on GitHub</a>`));
    ok(page.includes(`href="${blob}src/agent/${encoded}x#L12"`));
    ok(page.includes(`<a href="${blob}docs/a%26b.md"><strong>Guide &#38; notes</strong></a>`));
    ok(page.includes(`<a href="${blob}README.md">Readme</a>`));
    ok(page.includes('<a href="https://example.test/?a=1&#38;b=2">External</a>'));
    for (const label of ["Outside", "Nested escape", "Absolute", "Wrong scheme"]) {
      ok(page.includes(`<p>${label}</p>`));
    }
  });

  for (const branch of ["", "topic/../main", "topic//links", "./main"])
    test(`omits repository links for the unsafe branch ${JSON.stringify(branch)}`, () => {
      const page = renderPage(model, {
        repoUrl: "https://github.com/o/r",
        branch,
        architectureMarkdown: "[Development](development.md)",
      });
      ok(page.includes("<p>Development</p>"));
      ok(!page.includes("Open on GitHub"));
    });

  for (const repoUrl of ["http://github.com/o/r", "not a URL"])
    test(`omits repository links for ${repoUrl}`, () => {
      const page = renderPage(model, {
        repoUrl,
        branch: "main",
        architectureMarkdown: "[Development](development.md)",
      });
      ok(page.includes("<p>Development</p>"));
      ok(!page.includes("Open on GitHub"));
    });

  test("keeps unsupported upstream links as text and links HTTPS URLs", () => {
    const ledger = buildModel({
      extraction: extract([]),
      profiles: {},
      version: model.version,
      piVersion: model.piVersion,
      ledgerMarkdown: [
        "## Open",
        "### L1 · Upstream links",
        "- **Kind:** watch",
        "- **Upstream link:** javascript:noop data:text/plain http://example.test https:// https://example.test/?a=1&b=2",
      ].join("\n"),
    }).ledger;
    const page = renderPage({ ...model, ledger }, { branch: "main", architectureMarkdown: "" });
    ok(
      page.includes(
        'Upstream: javascript:noop data:text/plain http://example.test https:// <a href="https://example.test/?a=1&#38;b=2">https://example.test/?a=1&#38;b=2</a>',
      ),
    );
    doesNotMatch(page, /href="(?:javascript:|data:|http:)/);
  });
});
