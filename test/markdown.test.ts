/** The markdown parse shared by the web and Telegram doors (COD-190): blocks for the web, inline nodes for both. */
import { describe, expect, it } from "vitest";
import { MAX_DEPTH, parseInline, parseMarkdown } from "../src/lib/markdown.ts";

describe("inline markdown", () => {
  it("reads code, links and emphasis, and leaves unmatched markers and other schemes as text", () => {
    expect(parseInline("**bold** and *it* and `a*b` and ~~gone~~")).toEqual([
      { type: "strong", children: [{ type: "text", text: "bold" }] },
      { type: "text", text: " and " },
      { type: "em", children: [{ type: "text", text: "it" }] },
      { type: "text", text: " and " },
      { type: "code", text: "a*b" },
      { type: "text", text: " and " },
      { type: "strike", children: [{ type: "text", text: "gone" }] },
    ]);
    expect(parseInline("[site](https://example.com/a)")).toEqual([
      { type: "link", href: "https://example.com/a", children: [{ type: "text", text: "site" }] },
    ]);
    for (const text of [
      "[x](javascript:alert(1))",
      "[x](data:text/html,hi)",
      "2 * 3 = 6",
      "MIPI_DAILY_RUN_CAP",
      "**open",
    ]) {
      expect(parseInline(text), text).toEqual([{ type: "text", text }]);
    }
  });
});

describe("addresses without a name (MIPI-216)", () => {
  const link = (text: string, href = text) => ({
    type: "link",
    href,
    bare: true,
    children: [{ type: "text", text }],
  });
  const text = (value: string) => ({ type: "text", text: value });

  it("links an address in a sentence, without the marks around it", () => {
    const url = "https://example.com/a";
    for (const after of [".", ",", "!", "?", ":", ";", ")", "]", "*", "~", "_", "_.", ")."]) {
      expect(parseInline(`see ${url}${after} ok`), after).toEqual([
        text("see "),
        link(url),
        text(`${after} ok`),
      ]);
    }
    expect(parseInline("(https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual([
      text("("),
      link("https://en.wikipedia.org/wiki/Foo_(bar)"),
      text(")"),
    ]);
    expect(parseInline("http://x.dev/a_b_c and https://x.dev/*a*")).toEqual([
      link("http://x.dev/a_b_c"),
      text(" and "),
      link("https://x.dev/*a"),
      text("*"),
    ]);
  });

  it("reads <address> whole, to its closing bracket", () => {
    expect(parseInline("at <https://example.com/a_>.")).toEqual([
      text("at "),
      link("https://example.com/a_"),
      text("."),
    ]);
  });

  it("keeps the emphasis around an address", () => {
    const url = "https://example.com/a_b*c";
    for (const [marker, type] of [
      ["**", "strong"],
      ["__", "strong"],
      ["~~", "strike"],
      ["*", "em"],
      ["_", "em"],
    ] as const) {
      expect(parseInline(`${marker}${url}${marker}`), marker).toEqual([
        { type, children: [link(url)] },
      ]);
      expect(parseInline(`${marker}<${url}>${marker}`), marker).toEqual([
        { type, children: [link(url)] },
      ]);
    }
    expect(parseInline("**https://example.com/a**—more")).toEqual([
      { type: "strong", children: [link("https://example.com/a")] },
      text("—more"),
    ]);
  });

  it("closes underscores before a word that follows directly, and reads marks after a named link", () => {
    const url = "https://example.com/a";
    expect(parseInline(`__${url}__—more`)).toEqual([
      { type: "strong", children: [link(url)] },
      text("—more"),
    ]);
    expect(parseInline(`[${url}](${url})_._`)).toEqual([
      { type: "link", href: url, children: [text(url)] },
      { type: "em", children: [text(".")] },
    ]);
  });

  it("keeps emphasis with underscores whole around an address that holds some", () => {
    const base = "https://example.com/a";
    for (const url of [`${base}_/b`, `${base}_?x=1`, `${base}__?x=1`, `${base}/__init__.py`]) {
      expect(parseInline(`_${url}_`), url).toEqual([{ type: "em", children: [link(url)] }]);
      expect(parseInline(`__${url}__`), url).toEqual([{ type: "strong", children: [link(url)] }]);
    }
    expect(parseInline(`__see ${base}__—more`)).toEqual([
      { type: "strong", children: [text("see "), link(base)] },
      text("—more"),
    ]);
    expect(parseInline(`_${base}`)).toEqual([text("_"), link(base)]);
    expect(parseInline(`xhttps://example.com/a`)).toEqual([text("xhttps://example.com/a")]);
    expect(parseInline(`${base}_._ and ${base}_).`)).toEqual([
      link(base),
      text("_._ and "),
      link(base),
      text("_)."),
    ]);
    // A long run of marks is read in time.
    expect(parseInline(`${base}${"_.".repeat(20_000)}`)[0]).toEqual(link(base));
  });

  it("leaves other schemes, bare hosts, logins, code and a link's own name as they are", () => {
    for (const value of [
      "javascript:alert(1)",
      "<javascript:alert(1)>",
      "ftp://example.com/a",
      "example.com/a",
      "https://",
      "https://user:secret@example.com/a",
      "<https://user:secret@example.com/a>",
    ]) {
      expect(parseInline(value), value).toEqual([text(value)]);
    }
    expect(parseInline("`https://example.com`")).toEqual([
      { type: "code", text: "https://example.com" },
    ]);
    expect(parseInline("[**https://a.dev**](https://b.dev)")).toEqual([
      {
        type: "link",
        href: "https://b.dev",
        children: [{ type: "strong", children: [text("https://a.dev")] }],
      },
    ]);
  });
});

describe("nested lists and tick boxes (MIPI-216)", () => {
  const item = (value: string, lists: unknown[] = [], checked?: boolean) => ({
    checked,
    children: [{ type: "text", text: value }],
    lists,
  });
  const list = (ordered: boolean, items: unknown[], start = 1) => ({
    type: "list",
    ordered,
    start,
    items,
  });

  it("keeps a numbered list counting across its bullets", () => {
    expect(parseMarkdown("1. one\n   - a\n   - b\n2. two\n\t* c\n3. three")).toEqual([
      list(true, [
        item("one", [list(false, [item("a"), item("b")])]),
        item("two", [list(false, [item("c")])]),
        item("three"),
      ]),
    ]);
  });

  it("nests from two spaces more, and puts deeper items on the second level", () => {
    expect(parseMarkdown("- a\n - b\n   - c\n      - d\n     1. e\n- f")).toEqual([
      list(false, [
        item("a"),
        item("b", [list(false, [item("c"), item("d")]), list(true, [item("e")])]),
        item("f"),
      ]),
    ]);
  });

  it("starts another list where the kind changes on the first level", () => {
    expect(parseMarkdown("- a\n4. b")).toEqual([
      list(false, [item("a")]),
      list(true, [item("b")], 4),
    ]);
  });

  it("reads tick boxes, and leaves a link named x and a box without text alone", () => {
    expect(parseMarkdown("- [x] done\n- [ ] open\n  - [X] under\n- [ ]")).toEqual([
      list(false, [
        item("done", [], true),
        item("open", [list(false, [item("under", [], true)])], false),
        item("[ ]"),
      ]),
    ]);
    expect(parseMarkdown("- [x](https://example.com/a)")).toMatchObject([
      { items: [{ checked: undefined, children: [{ type: "link" }] }] },
    ]);
  });

  it("ends a table at an indented item", () => {
    expect(
      parseMarkdown("| a | b |\n|---|---|\n| c | d |\n  - e | f").map(({ type }) => type),
    ).toEqual(["table", "list"]);
  });
});

describe("what markdown-it is told to do otherwise (MIPI-221)", () => {
  const text = (value: string) => ({ type: "text", text: value });
  const paragraph = (...values: string[]) => ({
    type: "paragraph",
    lines: values.map((value) => [text(value)]),
  });

  it("leaves what a chat has no use for as text", () => {
    expect(parseMarkdown("Text:\n\n    indented & <b>bold</b> &amp; &#x202E;")).toEqual([
      paragraph("Text:"),
      paragraph("indented & <b>bold</b> &amp; &#x202E;"),
    ]);
    expect(parseMarkdown("Title\n---\n[a]: https://a.dev/x")).toMatchObject([
      paragraph("Title"),
      { type: "rule" },
      { type: "paragraph", lines: [[{ text: "[a]: " }, { type: "link", bare: true }]] },
    ]);
    expect(parseInline("![alt](https://a.dev/x.png)")).toMatchObject([
      { text: "!" },
      { type: "link", href: "https://a.dev/x.png" },
    ]);
    for (const value of ["[x]()", "get [Symbol.iterator]() {", "me@example.com", "<me@a.dev>"]) {
      expect(parseInline(value), value).toEqual([text(value)]);
    }
  });

  it("drops a backslash only before a character that marks something", () => {
    expect(parseInline("\\*a\\* b\\_c \\[d\\]")).toEqual([text("*a* b_c [d]")]);
    for (const value of ["C:\\new\\file.txt", "/^\\.tsx?$/", "a\\\\b", "end\\"]) {
      expect(parseInline(value), value).toEqual([text(value)]);
    }
  });

  it("closes bold after punctuation with a letter right behind it", () => {
    for (const [value, bold, after] of [
      ["**Note:**text", "Note:", "text"],
      ['**"quoted"**text', '"quoted"', "text"],
      ['**"quoted!"**text', '"quoted!"', "text"],
      ["**重要：**继续", "重要：", "继续"],
    ] as const) {
      expect(parseInline(value), value).toEqual([
        { type: "strong", children: [text(bold)] },
        text(after),
      ]);
    }
    expect(parseInline('say "**a**" (**b**)')).toMatchObject([
      { text: 'say "' },
      { type: "strong" },
      { text: '" (' },
      { type: "strong" },
      { text: ")" },
    ]);
  });

  it("reads a named link whose address has brackets, and longer runs of backticks", () => {
    expect(parseInline("[Foo](https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual([
      {
        type: "link",
        href: "https://en.wikipedia.org/wiki/Foo_(bar)",
        children: [text("Foo")],
      },
    ]);
    expect(parseInline("``a`b``")).toEqual([{ type: "code", text: "a`b" }]);
  });

  it("carries emphasis over a line's end", () => {
    const strong = (value: string) => [{ type: "strong", children: [text(value)] }];
    expect(parseMarkdown("**a\nb**")).toEqual([
      { type: "paragraph", lines: [strong("a"), strong("b")] },
    ]);
  });

  it("nests an item under the text of another, by spaces or tabs", () => {
    const nested = parseMarkdown("1. a\n   - b\n   - c\n2. d");
    expect(nested).toMatchObject([{ items: [{ lists: [{ items: [{}, {}] }] }, {}] }]);
    for (const source of ["1. a\n    - b\n    - c\n2. d", "1. a\n\t- b\n\t- c\n2. d"]) {
      expect(parseMarkdown(source), source).toEqual(nested);
    }
    // Two spaces are too few under `1. ` (CommonMark): the item stands beside it, and the numbers go on.
    expect(parseMarkdown("1. a\n  - b\n2. c")).toMatchObject([
      { ordered: true, start: 1 },
      { ordered: false },
      { ordered: true, start: 2 },
    ]);
  });

  it("keeps a second line in its item, and counts on after code in one", () => {
    expect(parseMarkdown("1. a\n   more\n2. b\n   ```sh\n   ls\n   ```\n3. c")).toMatchObject([
      {
        start: 1,
        items: [
          { children: [text("a"), { type: "break" }, text("more")] },
          { children: [text("b")] },
        ],
      },
      { type: "code", language: "sh", text: "ls" },
      { type: "list", ordered: true, start: 3, items: [{ children: [text("c")] }] },
    ]);
  });

  it("keeps what follows code in a nested item after it", () => {
    const blocks = parseMarkdown("- a\n  - b\n    ```\n    x\n    ```\n  - c\n- d");
    expect(blocks.map(({ type }) => type)).toEqual(["list", "code", "list", "list"]);
    expect(JSON.stringify(blocks)).toMatch(/"a".*"b".*"x".*"c".*"d"/);
  });

  it("leaves no empty bullet before a block in a nested item", () => {
    const code = { type: "code", text: "x" };
    const block = "```\n    x\n    ```";
    expect(parseMarkdown(`- a\n  - ${block}`)).toMatchObject([
      { items: [{ children: [text("a")], lists: [] }] },
      code,
    ]);
    expect(parseMarkdown(`- a\n  - b\n  - ${block}\n  - c`)).toMatchObject([
      { items: [{ children: [text("a")], lists: [{ items: [{ children: [text("b")] }] }] }] },
      code,
      { items: [{ children: [text("c")] }] },
    ]);
  });

  it("reads a marker four or more spaces in as more of the paragraph", () => {
    expect(parseMarkdown("Hello\n    2. in")).toEqual([
      { type: "paragraph", lines: [[text("Hello")], [text("2. in")]] },
    ]);
    expect(parseMarkdown("1. a\n       2. in\n2. b")).toMatchObject([
      {
        type: "list",
        items: [
          { children: [text("a"), { type: "break" }, text("2. in")] },
          { children: [text("b")] },
        ],
      },
    ]);
  });

  it("keeps code under a list as written", () => {
    const fence = "```";
    for (const source of [
      `- a\n${fence}md\n- b\n      - c\n${fence}`,
      `- a\n\n  ${fence}md\n  - b\n        - c\n  ${fence}\n- d`,
      `1. a\n   - b\n     ${fence}md\n     - b\n           - c\n     ${fence}`,
    ]) {
      const code = parseMarkdown(source).filter(({ type }) => type === "code");
      expect(code, source).toEqual([{ type: "code", language: "md", text: "- b\n      - c" }]);
    }
    // A fence inside code ends it only when it stands less than four spaces in.
    expect(parseMarkdown(`${fence}md\n    ${fence}\n${fence}\nDone`)).toEqual([
      { type: "code", language: "md", text: `    ${fence}` },
      paragraph("Done"),
    ]);
  });

  it("ends a list at a line no further in, and starts one at any number", () => {
    const types = (source: string) => parseMarkdown(source).map(({ type }) => type);
    expect(types("1. a\n2. b\nThat is all.")).toEqual(["list", "paragraph"]);
    expect(types("- a\n| x | y |\n|---|---|\n| 1 | 2 |")).toEqual(["list", "table"]);
    expect(types("1. a\n   - b\n   text")).toEqual(["list", "paragraph"]);
    expect(parseMarkdown("Then:\n2. b\n3. c")).toMatchObject([
      { type: "paragraph" },
      { type: "list", start: 2, items: [{}, {}] },
    ]);
  });

  it("splits a table's cells outside code only", () => {
    const code = (value: string) => [{ type: "code", text: value }];
    const row = (source: string) =>
      parseMarkdown(`| a | b |\n|---|---|\n${source}`).flatMap((block) =>
        block.type === "table" ? block.rows : [],
      );
    expect(row("| `x | ``a | b`` |")).toEqual([[[text("`x")], code("a | b")]]);
    expect(row("| \\`foo | `bar` |")).toEqual([[[text("`foo")], code("bar")]]);
    expect(row("| `a\\\\|` | b |")).toEqual([[code("a\\|"), [text("b")]]]);
    // A text with every character there is still gets read.
    const every = Array.from({ length: 0x10000 }, (_, unit) => String.fromCharCode(unit)).join("");
    expect(parseMarkdown(every).length).toBeGreaterThan(0);
  });

  it("keeps a link without a name or an address as written", () => {
    expect(parseInline("[](https://a.dev/x)")).toMatchObject([
      { text: "[](" },
      { type: "link", bare: true, href: "https://a.dev/x" },
      { text: ")" },
    ]);
    for (const value of ['[x]( "title")', "[x](   )", "[x](<>)", '[x](ftp://a.dev "t")']) {
      expect(parseInline(value), value).toEqual([text(value)]);
    }
  });

  it("leaves a single * between numbers alone", () => {
    for (const value of ["2*(3+4)*5", "a[i]*[j]*k"]) {
      expect(parseInline(value), value).toEqual([text(value)]);
    }
  });

  it("shows emphasis still open while a reply streams as text", () => {
    expect(parseMarkdown("**a\nb")).toEqual([paragraph("**a", "b")]);
    expect(parseMarkdown("see <https://a.dev/x")).toMatchObject([
      { lines: [[{ text: "see <" }, { type: "link", bare: true }]] },
    ]);
  });

  it("reads made-up text in time", () => {
    for (const source of [
      "> ",
      "- ",
      "*a ",
      "[",
      "[a](",
      "https://",
      "`|",
      "\\",
      "- a\n\n  - b\n",
    ]) {
      expect(parseMarkdown(source.repeat(5_000)).length, source).toBeGreaterThan(0);
    }
    expect(parseInline(`https://a.dev/${")_".repeat(20_000)}`)[0]).toMatchObject({ type: "link" });
  });
});

describe("markdown blocks", () => {
  it("reads headings, paragraphs, lists, quotes, code and rules", () => {
    const blocks = parseMarkdown(
      [
        "## Title",
        "",
        "First line",
        "second line",
        "",
        "- one",
        "* two",
        "",
        "3. three",
        "4. four",
        "",
        "> quoted **bold**",
        "> more",
        "",
        "```ts",
        "const a = 1 * 2;",
        "```",
        "",
        "---",
      ].join("\n"),
    );
    expect(blocks.map(({ type }) => type)).toEqual([
      "heading",
      "paragraph",
      "list",
      "list",
      "quote",
      "code",
      "rule",
    ]);
    expect(blocks[0]).toEqual({
      type: "heading",
      level: 2,
      children: [{ type: "text", text: "Title" }],
    });
    expect(blocks[1]).toEqual({
      type: "paragraph",
      lines: [[{ type: "text", text: "First line" }], [{ type: "text", text: "second line" }]],
    });
    expect(blocks[2]).toMatchObject({
      ordered: false,
      start: 1,
      items: [{ children: [{ text: "one" }] }, { children: [{ text: "two" }] }],
    });
    expect(blocks[3]).toMatchObject({ ordered: true, start: 3 });
    expect(blocks[4]).toMatchObject({ type: "quote", blocks: [{ type: "paragraph" }] });
    expect(blocks[5]).toEqual({ type: "code", language: "ts", text: "const a = 1 * 2;" });
  });

  it("runs a fence still open at the end to the end as code, as a reply does while it streams", () => {
    expect(parseMarkdown("Here:\n```js\nlet x = 1;\nlet y")).toEqual([
      { type: "paragraph", lines: [[{ type: "text", text: "Here:" }]] },
      { type: "code", language: "js", text: "let x = 1;\nlet y" },
    ]);
  });

  it("keeps text that looks like HTML as text", () => {
    expect(parseMarkdown('<script>alert("x")</script>')).toEqual([
      { type: "paragraph", lines: [[{ type: "text", text: '<script>alert("x")</script>' }]] },
    ]);
  });
});

describe("markdown edge cases", () => {
  it("keeps a heading's own # and drops only a closing run after a space", () => {
    expect(parseMarkdown("## C#")).toEqual([
      { type: "heading", level: 2, children: [{ type: "text", text: "C#" }] },
    ]);
    expect(parseMarkdown("### F# notes ###")).toEqual([
      { type: "heading", level: 3, children: [{ type: "text", text: "F# notes" }] },
    ]);
  });

  it("reads quotes nested past the limit as text", () => {
    const deep = parseMarkdown(`${"> ".repeat(MAX_DEPTH + 4)}deep`);
    let block = deep[0]!;
    let depth = 0;
    while (block.type === "quote") {
      depth += 1;
      block = block.blocks[0]!;
    }
    expect(depth).toBe(MAX_DEPTH);
    expect(block).toMatchObject({ type: "paragraph" });
  });
});

describe("markdown tables", () => {
  const text = (value: string) => [{ type: "text", text: value }];

  it("reads a GFM table that interrupts a paragraph, with alignment, and ends it at a line without a pipe", () => {
    const blocks = parseMarkdown(
      [
        "Workers:",
        "| Script | Deploy | Version |",
        "|:---|:-:|--:|",
        "| `mipi-staging` | Dec 23 | 0.2.0 |",
        "| plane | Dec 2 |",
        "| relay | Nov 27 | — | extra |",
        "Since Dec 17, nothing else.",
      ].join("\n"),
    );
    expect(blocks.map(({ type }) => type)).toEqual(["paragraph", "table", "paragraph"]);
    expect(blocks[1]).toEqual({
      type: "table",
      align: ["left", "center", "right"],
      header: [text("Script"), text("Deploy"), text("Version")],
      rows: [
        [[{ type: "code", text: "mipi-staging" }], text("Dec 23"), text("0.2.0")],
        // Short rows are padded and long ones cut, so every row has one cell per column.
        [text("plane"), text("Dec 2"), []],
        [text("relay"), text("Nov 27"), text("—")],
      ],
    });
  });

  it("keeps pipes inside code spans and escaped pipes as content", () => {
    const code = (value: string) => [{ type: "code", text: value }];
    const cells = (row: string) =>
      parseMarkdown(`| a | b | c |\n|---|---|---|\n${row}`).flatMap((block) =>
        block.type === "table" ? block.rows : [],
      );
    expect(cells("| `a|b` | x \\| y | `lone |")).toEqual([
      [code("a|b"), text("x | y"), text("`lone")],
    ]);
    // Models escape a pipe in code too, as GFM wants; the backslash must not show.
    expect(cells("| `string \\| null` | ``a|`b`` | `ls \\| grep foo`")).toEqual([
      [code("string | null"), code("a|`b"), code("ls | grep foo")],
    ]);
    // Outside a table a pipe in code is what it is, with its backslash.
    expect(parseMarkdown("`a|b` and `c\\|d`\n\n```\n`e|f`\n```")).toEqual([
      { type: "paragraph", lines: [[...code("a|b"), ...text(" and "), ...code("c\\|d")]] },
      { type: "code", text: "`e|f`" },
    ]);
  });

  it("reads a table inside a block quote", () => {
    expect(parseMarkdown("> | a | b |\n> |---|---|\n> | c | d |")).toEqual([
      {
        type: "quote",
        blocks: [
          {
            type: "table",
            align: [undefined, undefined],
            header: [text("a"), text("b")],
            rows: [[text("c"), text("d")]],
          },
        ],
      },
    ]);
  });

  it("is not a table without a delimiter row with a pipe, or when the column counts differ", () => {
    for (const markdown of ["a | b\n---", "a | b\nc | d", "| a | b |\n|---|---|---|", "| a |"]) {
      expect(
        parseMarkdown(markdown).some(({ type }) => type === "table"),
        markdown,
      ).toBe(false);
    }
  });

  it("shows a streaming table as text until its delimiter row arrives", () => {
    expect(parseMarkdown("| a | b |")).toEqual([{ type: "paragraph", lines: [text("| a | b |")] }]);
    expect(parseMarkdown("| a | b |\n|---|---|")).toEqual([
      { type: "table", align: [undefined, undefined], header: [text("a"), text("b")], rows: [] },
    ]);
  });
});
