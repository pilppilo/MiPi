import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SHORT_CODE } from "../src/client/Markdown.tsx";
import { silentChecks, TranscriptList } from "../src/client/Transcript.tsx";
import type { TranscriptEntry, ToolProgress } from "../src/client/session/session-state.ts";

const toolRequest: TranscriptEntry = {
  id: 2,
  conversationId: 1,
  kind: "pi.assistant",
  role: "assistant",
  text: "I will check.",
  timestamp: 1,
  canFork: true,
  toolCalls: [
    {
      callId: "call-1",
      name: "get_weather",
      args: { location: "Vienna" },
    },
  ],
};

/** Answers shown muted, as "Nothing to report". */
const quietAnswers = (entries: readonly TranscriptEntry[]): ReadonlySet<number> =>
  new Set(
    [...silentChecks(entries)].flatMap(([id, { failures }]) => (failures.length === 0 ? [id] : [])),
  );

const runningTool: ToolProgress = {
  callId: "call-1",
  name: "get_weather",
  status: "running",
  output: "Checking conditions",
};

function render(
  entries: readonly TranscriptEntry[],
  tools: readonly ToolProgress[],
  onFork?: (entryId: number) => void,
): string {
  return renderToStaticMarkup(
    createElement(TranscriptList, {
      entries,
      tools,
      runActive: true,
      onFork,
    }),
  );
}

const entry = (
  id: number,
  role: TranscriptEntry["role"],
  text: string,
  more: Partial<TranscriptEntry> = {},
): TranscriptEntry => ({ id, conversationId: 1, kind: "x", role, text, canFork: false, ...more });

describe("NO_SEND answers", () => {
  it("are quiet only after scheduled inputs with no failed tool", () => {
    const failed: Partial<TranscriptEntry> = {
      toolResult: { callId: "c", name: "t", isError: true },
    };
    const entries = [
      entry(1, "scheduled", "Check the oven"),
      entry(2, "assistant", "NO_SEND"),
      entry(3, "user", "Hi"),
      entry(4, "scheduled", "Check the door"),
      entry(5, "assistant", "NO_SEND"),
      entry(6, "scheduled", "Check the feed"),
      entry(7, "assistant", "", { toolCalls: [{ callId: "c", name: "t", args: {} }] }),
      entry(8, "tool", "broken", failed),
      entry(9, "assistant", "NO_SEND"),
      entry(10, "scheduled", "Check the mail"),
      entry(11, "assistant", "<think>none</think>NO_SEND"),
    ];
    expect([...quietAnswers(entries)]).toEqual([2, 11]);
    // An unanswered message before a compaction doesn't count against the checks after it.
    expect([
      ...quietAnswers([
        entry(20, "user", "Hi"),
        entry(21, "compaction", "Summary"),
        entry(22, "scheduled", "Check"),
        entry(23, "assistant", "NO_SEND"),
      ]),
    ]).toEqual([23]);
    const html = renderToStaticMarkup(
      createElement(TranscriptList, { entries: entries.slice(0, 2), tools: [], runActive: false }),
    );
    expect(html).toContain("Nothing to report");
    expect(html).not.toContain(">NO_SEND<");
  });
});

describe("what a reminder changed (MIPI-236)", () => {
  const changes = (answer?: number) => ({
    subject: 'The reminder "Tidy"',
    changes: [
      {
        service: "Plane",
        tool: "workitem_comment",
        action: "create",
        outcome: "changed" as const,
        times: 1,
      },
    ],
    ...(answer === undefined ? {} : { answer }),
  });
  const LINE = "1 change made in Plane";
  const STANDALONE = 'Your reminder "Tidy" made 1 change in Plane.';
  const render = (entries: readonly TranscriptEntry[], hideSystem = true) =>
    renderToStaticMarkup(
      createElement(TranscriptList, { entries, tools: [], runActive: false, hideSystem }),
    )
      .replaceAll("&quot;", '"')
      .replaceAll("&#x27;", "'");
  const count = (html: string, part: string) => html.split(part).length - 1;

  it.each([true, false])("shows it once, in place of a quiet answer (quiet chat: %s)", (quiet) => {
    const html = render(
      [
        entry(1, "scheduled", "Tidy"),
        entry(2, "assistant", "NO_SEND"),
        entry(3, "event", STANDALONE, { changes: changes(2) }),
      ],
      quiet,
    );
    // One card, which names the reminder.
    expect(count(html, LINE)).toBe(1);
    expect(count(html, "reminder-card-name")).toBe(1);
    expect(count(html, "<li>Plane · workitem_comment: create · done</li>")).toBe(1);
    expect(html).not.toContain("Nothing to report");
    expect(html).not.toContain("NO_SEND");
  });

  it("says nothing under an answer when the change worked (MIPI-241)", () => {
    const html = render([
      entry(1, "scheduled", "Tidy"),
      entry(2, "assistant", "All tidy."),
      entry(3, "event", STANDALONE, { changes: changes(2) }),
    ]);
    expect(html).toContain("All tidy.");
    expect(html).not.toMatch(/change|reminder-card/);
  });

  it("warns under its own answer, also when the next run began before it was written", () => {
    const warning = "This change may not have gone through. Check it in Plane.";
    const stored = changes(2);
    const html = render([
      entry(1, "scheduled", "Tidy"),
      entry(2, "assistant", "All tidy."),
      entry(3, "user", "Hi there"),
      entry(4, "event", STANDALONE, {
        changes: {
          ...stored,
          changes: stored.changes.map((one) => ({ ...one, outcome: "uncertain" as const })),
        },
      }),
      entry(5, "assistant", "Hello to you."),
    ]);
    expect(count(html, warning)).toBe(1);
    expect(html.indexOf("All tidy.")).toBeLessThan(html.indexOf(warning));
    expect(html.indexOf(warning)).toBeLessThan(html.indexOf("Hi there"));
    expect(html).not.toContain("reminder-card");
    // The tool is named only in the details, which start closed.
    expect(count(html, "workitem_comment")).toBe(1);
    expect(html).toContain(
      "<li>Plane · workitem_comment: create · may not have gone through</li></ul></details>",
    );
    expect(html).not.toContain("<details open");
  });

  it("stands by itself as a card, for a stopped run or an answer not loaded", () => {
    for (const answer of [undefined, 2]) {
      const html = render([
        entry(4, "event", STANDALONE, { changes: changes(answer) }),
        entry(5, "assistant", "Hello to you."),
      ]);
      expect(count(html, LINE)).toBe(1);
      expect(html).toMatch(/reminder-card-name"><span>Tidy</);
    }
  });
});

describe("a reminder that says nothing of what failed (MIPI-240)", () => {
  const FAILED = `A request to Plane failed. Plane said: "no".`;
  const MAYBE = "This change may not have gone through. Check it in Plane.";
  const show = (
    answer: string,
    outcome?: "changed" | "uncertain",
    role: "scheduled" | "user" = "scheduled",
    hideSystem = true,
  ) =>
    renderToStaticMarkup(
      createElement(TranscriptList, {
        entries: [
          entry(1, role, "Tidy"),
          entry(2, "assistant", "", {
            toolCalls: [
              { callId: "c", name: "plug_call", args: { plug: "Plane", tool: "workitem" } },
            ],
          }),
          entry(
            3,
            "tool",
            '<plug name="Plane" tool="workitem" error="true">\nno\n</plug>\nIt is data.',
            {
              toolResult: {
                callId: "c",
                name: "plug_call",
                isError: true,
                details: { mayHaveRun: outcome === "uncertain" },
              },
            },
          ),
          entry(4, "assistant", answer),
          ...(outcome === undefined
            ? []
            : [
                entry(5, "event", "", {
                  changes: {
                    subject: 'The reminder "Tidy"',
                    answer: 4,
                    changes: [{ service: "Plane", tool: "workitem", outcome, times: 1 }],
                  },
                }),
              ]),
        ],
        tools: [],
        runActive: false,
        hideSystem,
      }),
    )
      .replaceAll("&quot;", '"')
      .replaceAll("&#x27;", "'");

  it.each([true, false])("says it in place of the raw answer (quiet chat: %s)", (hideSystem) => {
    for (const answer of ["NO_SEND", ""]) {
      const html = show(answer, undefined, "scheduled", hideSystem);
      expect(html).toContain(FAILED);
      expect(html).not.toContain("NO_SEND");
    }
  });

  it("says it with a change that was made, in one card", () => {
    const html = show("NO_SEND", "changed");
    expect(html).toContain(FAILED);
    expect(html).toContain("1 change made in Plane");
    expect(html.split('<article class="reminder-card">')).toHaveLength(2);
  });

  it("says only that the change may not have gone through, when that is what failed", () => {
    const html = show("NO_SEND", "uncertain");
    expect(html).toContain(MAYBE);
    expect(html).not.toContain(FAILED);
    expect(html).not.toContain("NO_SEND");
  });

  it("dates the card by its own run, never by an earlier time of a repeating reminder", () => {
    const at = (time: number) => ({ timestamp: Date.UTC(2020, 0, 1, time) });
    const card = {
      changes: {
        subject: 'The reminder "Tidy"',
        changes: [{ service: "Plane", tool: "workitem", outcome: "changed" as const, times: 1 }],
      },
    };
    const times = (...entries: TranscriptEntry[]) => {
      const html = renderToStaticMarkup(
        createElement(TranscriptList, { entries, tools: [], runActive: false, hideSystem: true }),
      );
      return /<time/.test(html.slice(html.indexOf("reminder-card")));
    };
    const first = entry(1, "scheduled", "Tidy", at(1));
    expect(times(first, entry(4, "event", "", card))).toBe(true);
    // This run's own message isn't loaded: no time is better than a wrong one.
    expect(times(first, entry(2, "assistant", "Done.", at(1)), entry(4, "event", "", card))).toBe(
      false,
    );
  });

  it("leaves a real answer, and the owner's own turn, as they are", () => {
    expect(show("I tried.")).not.toContain(FAILED);
    expect(show("I tried.")).toContain("I tried.");
    expect(show("NO_SEND", undefined, "user")).not.toContain(FAILED);
  });
});

describe("a scheduled check whose tool failed (MIPI-239)", () => {
  type Call = { readonly args: Record<string, unknown>; readonly ok: boolean };
  /** A check that made these rounds of calls and then answered `NO_SEND`: whether the chat shows it as quiet. */
  const quietAfter = (...rounds: readonly Call[][]): boolean => {
    const entries = [entry(1, "scheduled", "Check")];
    const next = () => entries.length + 1;
    for (const calls of rounds) {
      const ids = calls.map((_, index) => `call-${next()}-${index}`);
      entries.push(
        entry(next(), "assistant", "", {
          toolCalls: calls.map(({ args }, index) => ({ callId: ids[index]!, name: "read", args })),
        }),
      );
      calls.forEach(({ ok }, index) =>
        entries.push(
          entry(next(), "tool", "", {
            toolResult: { callId: ids[index]!, name: "read", isError: !ok },
          }),
        ),
      );
    }
    const answer = next();
    entries.push(entry(answer, "assistant", "NO_SEND"));
    return quietAnswers(entries).has(answer);
  };
  const bad = (args: Call["args"]) => ({ args, ok: false });
  const good = (args: Call["args"]) => ({ args, ok: true });

  it("is quiet once a later round did the call right", () => {
    expect(quietAfter([bad({})], [good({ id: "A" })])).toBe(true);
    expect(quietAfter([bad({ id: "A" })], [bad({ id: "A" })], [good({ id: "A" })])).toBe(true);
    expect(quietAfter([bad({ id: "A" }), bad({ id: "B" })], [good({ id: "A" })])).toBe(false);
  });

  it("never takes a call of the turn before for one that isn't loaded", () => {
    const toolCalls = [{ callId: "call_0", name: "read", args: { id: "A" } }];
    const result = (isError: boolean) => ({
      toolResult: { callId: "call_0", name: "read", isError },
    });
    const quiet = quietAnswers([
      entry(1, "scheduled", "Check"),
      entry(2, "assistant", "", { toolCalls }),
      entry(3, "tool", "", result(false)),
      entry(4, "assistant", "All read."),
      entry(5, "scheduled", "Check"),
      // The entry that made this call isn't loaded, so nobody can say what it was for.
      entry(6, "tool", "", result(true)),
      entry(7, "assistant", "", { toolCalls }),
      entry(8, "tool", "", result(false)),
      entry(9, "assistant", "NO_SEND"),
    ]);
    expect(quiet.has(9)).toBe(false);
  });

  it("isn't quiet when the failure stands", () => {
    expect(quietAfter([bad({ id: "A" })])).toBe(false);
    expect(quietAfter([bad({ id: "A" })], [good({ id: "B" })])).toBe(false);
    // One beside it, in either order, or one before it.
    expect(quietAfter([bad({}), good({ id: "A" })])).toBe(false);
    expect(quietAfter([good({ id: "A" }), bad({})])).toBe(false);
    expect(quietAfter([good({ id: "A" })], [bad({ id: "A" })])).toBe(false);
  });
});

describe("transcript rendering", () => {
  it("hides system entries when asked, and shows them otherwise", () => {
    const system: TranscriptEntry = {
      id: 1,
      conversationId: 1,
      kind: "pi.system",
      role: "system",
      text: "You are MiPi, a concise personal assistant.",
      canFork: false,
    };
    const reply: TranscriptEntry = {
      ...system,
      id: 2,
      kind: "pi.assistant",
      role: "assistant",
      text: "Hi",
    };
    const markup = (hideSystem: boolean) =>
      renderToStaticMarkup(
        createElement(TranscriptList, {
          entries: [system, reply],
          tools: [],
          runActive: false,
          hideSystem,
        }),
      );
    expect(markup(true)).not.toContain("concise personal assistant");
    expect(markup(true)).toContain("Hi");
    expect(markup(false)).toContain("concise personal assistant");
  });

  it("keeps the fork action inside the entry header", () => {
    const userEntry: TranscriptEntry = {
      id: 1,
      conversationId: 1,
      kind: "pi.user",
      role: "user",
      text: "Hello",
      timestamp: 1,
      canFork: true,
    };
    const transcript = render([userEntry], [], () => undefined);
    const fork = transcript.indexOf(">Fork</button>");
    const headerEnd = transcript.indexOf("</header>");

    expect(fork).toBeGreaterThan(0);
    expect(fork).toBeLessThan(headerEnd);
    expect(transcript).toContain('aria-label="Fork from this entry"');
    expect(transcript).toContain('title="Entry (id: 1)"');
    expect(transcript).not.toContain("<footer");
  });

  it("replaces inline progress with the committed result for the same tool call", () => {
    const running = render([toolRequest], [runningTool]);

    expect(running).toContain("get_weather");
    expect(running).toContain("Running");
    expect(running).toContain("Checking conditions");
    expect(running).toContain("Vienna");
    expect(running).not.toContain("Tool activity");
    expect(running).not.toContain("Tool call:");

    const result: TranscriptEntry = {
      id: 3,
      conversationId: 1,
      kind: "pi.tool-result",
      role: "tool",
      text: "Sunny, 21°C",
      timestamp: 2,
      canFork: false,
      toolResult: {
        callId: "call-1",
        name: "get_weather",
        isError: false,
        details: { source: "forecast" },
      },
    };
    const completed = render([toolRequest, result], [{ ...runningTool, status: "done" }]);

    expect(completed.match(/get_weather/g)).toHaveLength(1);
    expect(completed).toContain("Completed");
    expect(completed).toContain("Sunny, 21°C");
    expect(completed).toContain("forecast");
    expect(completed).not.toContain("Running");
    expect(completed).not.toContain("Checking conditions");
  });
  it("pairs reused provider call IDs with results in transcript order", () => {
    const secondRequest: TranscriptEntry = {
      ...toolRequest,
      id: 4,
      text: "I will check again.",
      toolCalls: [
        {
          callId: "call-1",
          name: "get_weather",
          args: { location: "Graz" },
        },
      ],
    };
    const result = (id: number, text: string): TranscriptEntry => ({
      id,
      conversationId: 1,
      kind: "pi.tool-result",
      role: "tool",
      text,
      canFork: false,
      toolResult: {
        callId: "call-1",
        name: "get_weather",
        isError: false,
      },
    });

    const transcript = render(
      [toolRequest, result(3, "Vienna result"), secondRequest, result(5, "Graz result")],
      [],
    );

    expect(transcript.match(/Vienna result/g)).toHaveLength(1);
    expect(transcript.match(/Graz result/g)).toHaveLength(1);
    expect(transcript.indexOf("Vienna result")).toBeLessThan(transcript.indexOf("Graz result"));
  });
});

describe("formatted replies (COD-190)", () => {
  it("renders an assistant reply's markdown, and a user's message as written", () => {
    const html = render(
      [
        entry(1, "user", "**not bold** and `not code`"),
        entry(
          2,
          "assistant",
          "**The problem:** it's *slow*.\n\n- one `code`\n- two [docs](https://example.com/docs)\n\n```\nlet x = 1;\n```",
        ),
      ],
      [],
    );
    expect(html).toContain("<p>**not bold** and `not code`</p>");
    expect(html).toContain("<strong>The problem:</strong> it&#x27;s <em>slow</em>.");
    expect(html).toContain('<ul><li>one <code class="markdown-code-short">code</code></li>');
    expect(html).toContain(
      '<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">docs</a>',
    );
    expect(html).toContain("<pre><code>let x = 1;</code></pre>");
    expect(html).not.toContain("**The problem");
  });

  it("renders a table in a scrolling region, and keeps only short code from wrapping", () => {
    const long = "a".repeat(40);
    const html = render(
      [
        entry(
          1,
          "assistant",
          `| Script | Version |\n|---|--:|\n| \`mipi-staging\` | 0.2.0 |\n\nSee \`${long}\`.`,
        ),
      ],
      [],
    );
    expect(html).toContain(
      '<div class="markdown-table" role="region" aria-label="Table" tabindex="0"><table>',
    );
    expect(html).toContain(
      '<thead><tr><th scope="col">Script</th><th scope="col" class="markdown-align-right">Version</th></tr></thead>',
    );
    expect(html).toContain(
      '<td><code class="markdown-code-short">mipi-staging</code></td><td class="markdown-align-right">0.2.0</td>',
    );
    expect(html).toContain(`<code>${long}</code>`);
    expect(html).not.toContain("|---|");
  });

  it("keeps inline code of up to SHORT_CODE characters whole, and lets one more wrap", () => {
    const short = "a".repeat(SHORT_CODE);
    const html = render([entry(1, "assistant", `\`${short}\` and \`${short}b\``)], []);
    expect(html).toContain(`<code class="markdown-code-short">${short}</code>`);
    expect(html).toContain(`<code>${short}b</code>`);
  });

  it("shows an address without a name short, and keeps all of it in the link", () => {
    for (const [href, shown] of [
      ["https://example.com/", ""],
      ["https://example.com/billing", "/billing"],
      ["https://example.com/billing/", "/billing"],
      ["https://example.com/a/b", "/…/b"],
      ["https://example.com/a/b/c/?x=1&y=2#z", "/…/c"],
      ["https://example.com/caf%C3%A9", "/café"],
      ["https://example.com/a%20b", "/a%20b"],
      ["https://example.com/a%E2%80%AEb", "/a%E2%80%AEb"],
      ["https://example.com/%FF", "/%FF"],
      [`https://example.com/${"%C3%A9".repeat(41)}`, `/${"é".repeat(40)}…`],
      [`https://example.com/${"a".repeat(41)}`, `/${"a".repeat(40)}…`],
    ] as const) {
      const escaped = href.replaceAll("&", "&amp;");
      expect(render([entry(1, "assistant", `See ${href} now`)], [])).toContain(
        `See <a href="${escaped}" title="${escaped}" target="_blank" rel="noopener noreferrer">example.com${shown}</a> now`,
      );
    }
  });

  it("puts a code block's language and its own Copy above the code", () => {
    const html = render([entry(1, "assistant", "```ts\nlet x = 1;\n```")], []);
    expect(html).toMatch(
      /<div class="markdown-code"><div class="markdown-code-head"><span>ts<\/span>.*aria-label="Copy code".*<\/div><pre><code class="language-ts">let x = 1;<\/code><\/pre><\/div>/,
    );
  });

  it("nests a list under its item, and shows tick boxes that can't be changed", () => {
    const html = render([entry(1, "assistant", "1. one\n   - a\n2. two\n\n- [x] b\n- [ ] c")], []);
    expect(html).toContain("<ol><li>one<ul><li>a</li></ul></li><li>two</li></ol>");
    expect(html).toMatch(/aria-label="Done"><svg.*<\/svg><\/span><span class="markdown-done">b</);
    expect(html).toContain('aria-label="Not done"></span><span>c</span>');
    expect(html).not.toContain("<input");
  });

  it("keeps HTML and other link schemes in a reply as text", () => {
    const html = render(
      [
        entry(
          1,
          "assistant",
          '<script>alert("x")</script> [click](javascript:alert(1)) <img src=x onerror=alert(1)>',
        ),
      ],
      [],
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<a ");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("[click](javascript:alert(1))");
  });
});

describe("tool output (COD-190)", () => {
  const fetched = `<fetched url="https://example.com/">\n${"Page text. ".repeat(100)}\n</fetched>`;
  const call: TranscriptEntry = {
    ...entry(1, "assistant", ""),
    toolCalls: [{ callId: "f1", name: "web_fetch", args: { url: "https://example.com/" } }],
  };
  const result = (text: string, isError = false, details?: unknown): TranscriptEntry =>
    entry(2, "tool", text, {
      toolResult: {
        callId: "f1",
        name: "web_fetch",
        isError,
        ...(details === undefined ? {} : { details }),
      },
    });

  it("collapses a long result behind its URL and size", () => {
    const html = render(
      [call, result(fetched, false, { url: "https://example.com/", cut: false })],
      [],
    );
    expect(html).toContain(
      `<details class="tool-output"><summary>https://example.com/ · ${fetched.length.toLocaleString("en-US")} characters</summary>`,
    );
    expect(html).not.toMatch(/<details class="tool-output" open/);
  });

  it("names blank output, or output with an empty URL, by a word instead of nothing", () => {
    const html = render([call, result(" \n".repeat(20), false, { url: "  " })], []);
    expect(html).toContain("<summary>Output · 40 characters</summary>");
  });

  it("keeps a short result and a failed one open", () => {
    expect(render([call, result("Not fetched: IP addresses are refused.")], [])).not.toContain(
      "tool-output",
    );
    const failed = render([call, result(`Error: ${"x".repeat(2000)}`, true)], []);
    expect(failed).not.toContain('class="tool-output"');
    expect(failed).toContain("Error: xxx");
  });
});

// COD-248: the stamp the model read is the system's, not the owner's message.
describe("message stamps", () => {
  const stamped: TranscriptEntry = {
    id: 5,
    conversationId: 1,
    kind: "pi.user",
    role: "user",
    text: "Test",
    canFork: true,
    stamp: { speaker: "jerome", time: "Fri, Nov 27, 2026, 16:32 CST" },
  };
  const render = (hideSystem: boolean) =>
    renderToStaticMarkup(
      createElement(TranscriptList, {
        entries: [stamped],
        tools: [],
        runActive: false,
        hideSystem,
      }),
    );

  it("hides the stamp by default and shows it with the system entries", () => {
    const hidden = render(true);
    expect(hidden).toContain("<p>Test</p>");
    expect(hidden).not.toContain("16:32 CST");
    expect(hidden).not.toContain("message-stamp");
    expect(render(false)).toContain(
      '<p class="message-stamp">jerome · Fri, Nov 27, 2026, 16:32 CST</p><p>Test</p>',
    );
  });
});

describe("the quiet chat (MIPI-129, MIPI-32)", () => {
  const calls = (id: number, text: string, ...names: string[]): TranscriptEntry =>
    entry(id, "assistant", text, {
      toolCalls: names.map((name, index) => ({ callId: `${id}-${index}`, name, args: { a: 1 } })),
    });
  const result = (id: number, callId: string, name: string, isError = false): TranscriptEntry =>
    entry(id, "tool", "Raw result", { toolResult: { callId, name, isError, details: { raw: 1 } } });
  const quiet = (entries: readonly TranscriptEntry[], more: object = {}) =>
    renderToStaticMarkup(
      createElement(TranscriptList, {
        entries,
        tools: [],
        runActive: false,
        hideSystem: true,
        ...more,
      }),
    );
  /** The folded lines, as read. */
  const lines = (html: string) =>
    [...html.matchAll(/<details class="tool-fold"><summary[^>]*>(.*?)<\/summary>/g)].map(
      ([, line]) => line!.replace(/<[^>]+>/g, ""),
    );

  it("folds a run's tool calls into one line by plain name, with no raw card", () => {
    const entries = [
      calls(1, "", "schedule"),
      result(2, "1-0", "schedule"),
      calls(3, "", "brand_new_tool", "schedule"),
      result(4, "3-0", "brand_new_tool"),
      result(5, "3-1", "schedule"),
      entry(6, "assistant", "Done."),
    ];
    const html = quiet(entries);
    expect(lines(html)).toEqual(["Reminders (2), Brand new tool"]);
    expect(html).not.toMatch(/tool-execution|Arguments|Tool request|>Details</);
    // With the system entries shown, every card is there.
    expect(quiet(entries, { hideSystem: false }).match(/class="tool-execution /g)).toHaveLength(3);
  });

  it("starts a new line when the model says something, and names a failure, a stop and a running call", () => {
    const html = quiet([
      calls(1, "Let me look.", "web_fetch"),
      result(2, "1-0", "web_fetch", true),
      calls(3, "Once more.", "web_fetch"),
    ]);
    expect(lines(html)).toEqual(["Web pages · failed", "Web pages · stopped"]);
    expect(html).toContain("Let me look.");
    const running = quiet([calls(3, "", "web_fetch")], { runActive: true });
    expect(running).toContain('<summary aria-busy="true">');
    expect(lines(running)).toEqual(["Web pages"]);
  });

  it("puts copy on every reply, always shown on the last one once nothing runs", () => {
    const entries = [
      entry(1, "assistant", "One"),
      calls(2, "On the way", "schedule"),
      entry(3, "assistant", "Two"),
    ];
    const html = quiet(entries, { settled: true });
    expect(html.match(/aria-label="Copy reply"/g)).toHaveLength(2);
    expect(html.match(/message-actions--last/g)).toHaveLength(1);
    expect(html.indexOf("message-actions--last")).toBeGreaterThan(html.indexOf("Two"));
    expect(quiet(entries)).not.toContain("message-actions--last");
  });

  it("says once, in words, why a reply failed, and nothing for one stopped before it spoke", () => {
    const html = quiet([
      entry(1, "assistant", '401: {"type":"authentication_error","message":"Invalid credential"}', {
        ended: "failed",
      }),
      entry(2, "assistant", "Request was aborted", { ended: "stopped" }),
    ]);
    expect(html).toContain(">The reply failed: Invalid credential (401)</p>");
    expect(html).not.toContain("Request was aborted");
    expect(html).not.toContain("Copy reply");
  });
});
