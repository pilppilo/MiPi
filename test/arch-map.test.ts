import { describe, expect, it } from "vitest";
import {
  areaOf,
  buildModel,
  docComment,
  layout,
  markdown,
  renderPage,
  unionTypes,
} from "../scripts/arch.ts";

// Built so the ledger check (which reads test/) doesn't take this file's examples for real markers.
const MARKER = ["pi", "ledger"].join("-");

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
    text: `import { Harness } from "@earendil-works/pi-durable";\nimport { core } from "../core.ts";\n`,
  },
  {
    path: "src/doors/index.ts",
    text: `import { webDoor } from "./web/index.ts";\nexport const DOORS = [webDoor];\n`,
  },
  {
    path: "src/doors/web/index.ts",
    text: `/** The web door. */\nimport { core } from "../../agent/core.ts";\n`,
  },
  {
    path: "src/extensions/builtins.ts",
    text: `import { memoryExtension } from "./builtin/memory/index.ts";\nexport const BUILT_IN_EXTENSIONS: readonly X[] = [\n  memoryExtension,\n];\n`,
  },
  {
    path: "src/extensions/builtin/memory/index.ts",
    text: `/** Memory. */\nimport { core } from "../../../agent/core.ts";\nexport const REMEMBER_TOOL_NAME = "remember";\n`,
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

const model = buildModel({
  files,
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
  it("names areas from folders", () => {
    expect(areaOf("src/agent/agent-do.ts")?.id).toBe("root");
    expect(areaOf("src/agent/pi/models.ts")?.id).toBe("pi");
    expect(areaOf("src/agent/answers.ts")?.id).toBe("core");
    expect(areaOf("src/doors/telegram/channel.ts")?.id).toBe("door:telegram");
    expect(areaOf("src/extensions/optional/opencode-go/usage.ts")).toEqual({
      id: "ext:opencode-go",
      label: "opencode-go (optional)",
      kind: "extension",
    });
    expect(areaOf("src/client/session/transport.ts")?.id).toBe("client-session");
    expect(areaOf("scripts/arch.ts")).toBeUndefined();
  });

  it("reads doc comments and protocol unions", () => {
    expect(docComment("/**\n * One.\n *\n * Two.\n */\nimport x;")).toBe("One.\n\nTwo.");
    expect(docComment("import x;\n/** Later. */")).toBe("");
    expect(unionTypes(files[9]!.text, "ClientCommand")).toEqual(["prompt.submit", "usage.read"]);
  });

  it("counts imports between areas and flags the ones the tiers forbid", () => {
    const edge = (from: string, to: string) =>
      model.edges.find((e) => e.from === from && e.to === to);
    expect(edge("root", "core")?.count).toBe(1);
    expect(edge("pi", "pkg:pi")?.problem).toBeUndefined();
    expect(edge("ext:sneaky", "door:web")?.problem).toBe("an extension imports only core");
    const tiers = model.checks.find((check) => check.name.startsWith("Area imports"));
    expect(tiers?.problems.map((problem) => problem.file)).toEqual([
      "src/extensions/builtin/sneaky/index.ts",
    ]);
  });

  it("lists doors, extensions, tools, Worker calls, protocol handlers and the ledger", () => {
    expect(model.doors.map((door) => [door.name, door.doc])).toEqual([["web", "The web door."]]);
    expect(
      model.extensions.map((extension) => [extension.name, extension.tier, extension.tools]),
    ).toEqual([["memory", "built-in", ["remember"]]]);
    expect(
      model.tools.map((tool) => [tool.name, tool.definedIn.map((place) => place.file)]),
    ).toEqual([
      ["list_cobots", []],
      ["missing_tool", []],
      ["remember", ["src/extensions/builtin/memory/index.ts"]],
    ]);
    expect(model.workerFiles[0]).toMatchObject({ paths: ["/api/health"], calls: ["relayAdmit"] });
    expect(model.agentMethods.map((method) => method.name)).toEqual(["relayAdmit"]);
    expect(model.commands).toEqual([
      { type: "prompt.submit", handledIn: [{ file: "src/agent/agent-do.ts", line: 12 }] },
      { type: "usage.read", handledIn: [] },
    ]);
    expect(model.events[0]?.handledIn.map((place) => place.file)).toEqual(["src/client/App.tsx"]);
    expect(
      model.ledger.map((entry) => [entry.id, entry.open, entry.places.map((place) => place.file)]),
    ).toEqual([
      ["L1", true, ["src/agent/core.ts"]],
      ["L2", false, []],
    ]);
  });

  it("keeps core above the Pi seam when the two import each other", () => {
    const { placed } = layout(model);
    const rank = (id: string) => placed.find((place) => place.area.id === id)!.rank;
    expect(rank("core")).toBeLessThan(rank("pi"));
    expect(rank("worker")).toBeLessThan(rank("root"));
  });

  it("renders the same page twice, with values escaped", () => {
    const options = {
      repoUrl: "https://github.com/o/r",
      branch: "main",
      architectureMarkdown: "# A\n\nSee `src/agent/core.ts` and <b>.\n",
    };
    const page = renderPage(model, options);
    expect(renderPage(model, options)).toBe(page);
    expect(page.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(page).toContain('data-file="src/agent/core.ts"');
    expect(page).toContain("&#60;b&#62;");
    expect(page).toContain("missing_tool");
  });

  it("renders the Markdown the docs use", () => {
    const html = markdown(
      "## Title\n\n1. One\n2. Two\n\n| A | B |\n| - | - |\n| `x` | **y** |\n",
      new Set(),
      () => "",
    );
    expect(html).toContain("<h3>Title</h3>");
    expect(html).toContain("<ol><li>One</li><li>Two</li></ol>");
    expect(html).toContain("<td><code>x</code></td><td><strong>y</strong></td>");
  });

  it("encodes repository paths and escapes complete link attributes", () => {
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
    expect(page).toContain(`<a href="${blob}src/agent/${encoded}">Open on GitHub</a>`);
    expect(page).toContain(`href="${blob}src/agent/${encoded}x#L12"`);
    expect(page).toContain(`<a href="${blob}docs/a%26b.md"><strong>Guide &#38; notes</strong></a>`);
    expect(page).toContain(`<a href="${blob}README.md">Readme</a>`);
    expect(page).toContain('<a href="https://example.test/?a=1&#38;b=2">External</a>');
    for (const label of ["Outside", "Nested escape", "Absolute", "Wrong scheme"]) {
      expect(page).toContain(`<p>${label}</p>`);
    }
  });

  it.each(["", "topic/../main", "topic//links", "./main"])(
    "omits repository links for the unsafe branch %j",
    (branch) => {
      const page = renderPage(model, {
        repoUrl: "https://github.com/o/r",
        branch,
        architectureMarkdown: "[Development](development.md)",
      });
      expect(page).toContain("<p>Development</p>");
      expect(page).not.toContain("Open on GitHub");
    },
  );

  it.each(["http://github.com/o/r", "not a URL"])("omits repository links for %s", (repoUrl) => {
    const page = renderPage(model, {
      repoUrl,
      branch: "main",
      architectureMarkdown: "[Development](development.md)",
    });
    expect(page).toContain("<p>Development</p>");
    expect(page).not.toContain("Open on GitHub");
  });

  it("keeps unsupported upstream links as text and links HTTPS URLs", () => {
    const ledger = buildModel({
      files: [],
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
    expect(page).toContain(
      'Upstream: javascript:noop data:text/plain http://example.test https:// <a href="https://example.test/?a=1&#38;b=2">https://example.test/?a=1&#38;b=2</a>',
    );
    expect(page).not.toMatch(/href="(?:javascript:|data:|http:)/);
  });
});
