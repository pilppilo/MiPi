/** Workbench (COD-249): one bot's running and waiting work by plain name, its steps, and the other bots. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { canStop, durationText, Workbench } from "../src/client/Workbench.tsx";
import { tasksOfBot } from "../src/client/session/bots-list.ts";
import type {
  ConversationSummary,
  PlanSummary,
  TaskGraph,
  WorkerSummary,
} from "../src/protocol.ts";

const conversations: ConversationSummary[] = [
  { id: 4, kind: "main", name: "MiPi" },
  { id: 6, kind: "bot", name: "Planner" },
  { id: 7, kind: "cobot", bot: 6, name: "Trips" },
  { id: 8, owner: { conversationId: 6 } },
  { id: 9, kind: "bot", name: "Reader" },
];

const task = (id: number, kind: string, conversationId: number, state: object, owner?: number) => ({
  id,
  kind,
  conversationId,
  ...(owner === undefined ? {} : { owner }),
  background: false,
  abortRequested: false,
  state,
  conversations: [],
});

const graph = {
  tasks: {
    "1": task(1, "pi.generation", 6, { status: "running", phase: "generate" }),
    "2": task(2, "app.reminder", 6, {
      status: "sleeping",
      phase: "wait",
      until: Date.UTC(2026, 10, 28, 15, 0),
    }),
    "3": task(3, "pi.generation", 7, { status: "running", phase: "generate" }),
    "4": task(4, "pi.generation", 8, { status: "pending", phase: "start" }),
    "5": task(5, "pi.generation", 9, { status: "running", phase: "generate" }),
    "6": task(6, "app.reminder", 7, {
      status: "sleeping",
      phase: "wait",
      until: Date.UTC(2026, 10, 29),
    }),
  },
} as unknown as TaskGraph;

describe("a bot's tasks", () => {
  it("are its own, its cobots' and its subagents', never another bot's", () => {
    expect(tasksOfBot(conversations, graph, 6).map(({ id }) => id)).toEqual([1, 2, 3, 4, 6]);
    expect(tasksOfBot(conversations, graph, 9).map(({ id }) => id)).toEqual([5]);
    expect(tasksOfBot(conversations, graph, 4)).toEqual([]);
    expect(tasksOfBot(conversations, undefined, 6)).toEqual([]);
  });
});

const label = (summary: ConversationSummary): string => summary.name ?? `Chat ${summary.id}`;

const render = (bot: number, overrides: Partial<Parameters<typeof Workbench>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(Workbench, {
      bot: conversations.find(({ id }) => id === bot)!,
      label,
      bots: [conversations[0]!, conversations[1]!, conversations[4]!],
      conversations,
      graph,
      tools: [
        { callId: "a", name: "search_history", status: "done" },
        { callId: "b", name: "web_fetch", status: "running" },
      ],
      activity: new Map([
        [6, "running"],
        [9, "running"],
      ]),
      unread: new Set([9]),
      approvals: [],
      needsApproval: new Set(),
      canDecideApproval: true,
      onDecideApproval: async () => ({ ok: true }),
      onOpenBot: () => {},
      stopping: new Set(),
      ...overrides,
    }),
  );

describe("Workbench", () => {
  it("shows what the bot is running, with the open conversation's steps by plain name", () => {
    const html = render(6);
    const running = html.match(/aria-labelledby="workbench-running">(.*?)<\/section>/)?.[1] ?? "";
    expect(running.match(/class="workbench-card workbench-card--running"/g)).toHaveLength(3);
    expect(running).toContain("Answering");
    expect(running).toMatch(
      /workbench-step--done.*Past chats<span class="visually-hidden"> · Done</,
    );
    expect(running).toMatch(
      /workbench-step--running.*Web pages<span class="visually-hidden"> · Running</,
    );
    // A cobot's or a helper's run says which, and has no steps of the open conversation.
    expect(running.match(/for a cobot/g)).toHaveLength(1);
    expect(running.match(/for a helper/g)).toHaveLength(1);
    expect(running.match(/aria-label="Activity"/g)).toHaveLength(1);
    expect(running).not.toMatch(/search_history|web_fetch|pi\.generation/);
  });

  it("puts approvals for this bot, its cobots and helpers before Running now", () => {
    const html = render(6, {
      approvals: [6, 7, 8, 9].map((conversationId) => ({
        id: String(conversationId),
        conversationId,
        tool: "remember",
        summary: "Save lesson " + conversationId,
        reason: "This turn read a web page.",
        arguments: "{}",
      })),
      needsApproval: new Set([6, 9]),
    });
    const approvals =
      html.match(/aria-labelledby="workbench-approvals">(.*?)<\/section>/)?.[1] ?? "";
    expect(approvals).toContain("Waiting on you");
    expect(approvals.match(/class="approval-card"/g)).toHaveLength(3);
    expect(approvals).toContain("for a cobot");
    expect(approvals).toContain("for a helper");
    expect(approvals).toMatch(/title="remember">Remember</);
    expect(approvals).not.toContain("Save lesson 9");
    expect(html.indexOf("Waiting on you")).toBeLessThan(html.indexOf("Running now"));
    expect(html).toMatch(
      /<strong>Reader<\/strong><span>Working · new messages · needs approval<\/span>/,
    );
    expect(render(6)).not.toContain("Waiting on you");
  });

  describe("plans (MIPI-174)", () => {
    const plan = (content: string): PlanSummary => ({
      entries: [
        { id: "s1", content: "Find the pages", status: "completed" },
        { id: "s2", content, status: "in_progress" },
      ],
      updatedAt: 1,
    });
    const worker = (
      conversationId: number,
      parentId: number,
      overrides: Partial<WorkerSummary> = {},
    ): WorkerSummary => ({
      conversationId,
      parentId,
      task: "Compare them",
      more: 0,
      activity: { kind: "thinking" },
      ...overrides,
    });
    const section = (html: string, id: string) =>
      html.match(new RegExp(`aria-labelledby="workbench-${id}">(.*?)</section>`))?.[1] ?? "";

    it("shows the bot's own plan with its steps, also when nothing runs", () => {
      const html = render(4, { tools: [], plan: plan("Read them") });
      expect(section(html, "plan")).toContain("Find the pages");
      expect(section(html, "plan")).toContain("1 of 2");
      expect(section(html, "plan")).toContain("Updated ");
      expect(section(html, "plan")).not.toContain("worker-mark--working");
      expect(html).toContain("Nothing running. MiPi is asleep.");
      expect(section(render(4), "plan")).toBe("");
    });

    it("shows a purpose bot working for MiPi, with its plan, Open and Stop", () => {
      const html = render(4, {
        tools: [],
        workers: [worker(9, 4, { plan: plan("Read them") })],
        onStopWorker: () => {},
      });
      const working = section(html, "workers");
      expect(working).toContain("Working for MiPi");
      expect(working).toContain("<strong>Reader</strong> · Read them");
      expect(working).toContain("Find the pages");
      expect(working).toContain('aria-label="Open Reader"');
      expect(working).toContain('aria-label="Stop Reader"');
      // Something runs for it, so it doesn't say that nothing does.
      expect(html).not.toContain("Nothing running");
      // Offline, or in an archived chat, there is no Stop.
      expect(section(render(4, { workers: [worker(9, 4)] }), "workers")).not.toContain("Stop");
    });

    it("shows the card of a purpose bot that needs a yes for this bot's work, and each card once", () => {
      const asks = (conversationId: number) => ({
        id: String(conversationId),
        conversationId,
        tool: "plug_call",
        summary: `Asks ${conversationId}`,
        reason: "r",
        arguments: "{}",
      });
      const cards = (bot: number, workers: readonly WorkerSummary[]) =>
        section(render(bot, { workers, approvals: [asks(7), asks(9)] }), "approvals");
      const asking = cards(4, [worker(9, 4, { activity: { kind: "approval" } })]);
      expect(asking).toContain("Reader wants to");
      expect(asking).toContain("Asks 9");
      expect(asking).not.toContain("for a cobot");
      expect(asking).not.toContain("Asks 7");
      // It asks for something else while MiPi's work waits there: none of MiPi's.
      expect(cards(4, [worker(9, 4, { activity: { kind: "queued" } })])).toBe("");
      // A cobot's card was here already.
      const cobot = cards(6, [worker(7, 6, { activity: { kind: "approval" } })]);
      expect(cobot.match(/class="approval-card"/g)).toHaveLength(1);
    });

    it("shows a cobot at work once, and keeps its reminder under Waiting", () => {
      const html = render(6, { workers: [worker(7, 6)] });
      expect(section(html, "workers")).toContain("<strong>Trips</strong> is thinking");
      expect(section(html, "running")).not.toContain("for a cobot");
      expect(section(html, "waiting")).toContain("for a cobot");
    });

    it("keeps what a cobot runs while this bot's work waits there", () => {
      const html = render(6, { workers: [worker(7, 6, { activity: { kind: "queued" } })] });
      expect(section(html, "workers")).toContain("<strong>Trips</strong> is waiting its turn");
      expect(section(html, "running")).toContain("for a cobot");
      // Only waiting: nothing is running for MiPi.
      expect(
        render(4, { workers: [worker(9, 4, { activity: { kind: "queued" } })], tools: [] }),
      ).toContain("Nothing running");
    });
  });

  it("shows a masked Vault form for a missing secret", () => {
    const html = render(6, {
      approvals: [
        {
          id: "101",
          conversationId: 7,
          tool: "vault_request_secret",
          summary: "Add a Vault secret",
          reason: "Review the policy.",
          arguments: "{}",
          secretRequest: {
            kind: "secret",
            purpose: "Read the project list",
            botId: 6,
            host: "api.example.com",
            methods: ["GET"],
            readOnly: true,
            untrustedRun: false,
            notFromOwner: false,
          },
        },
      ],
    });
    expect(html).toContain('action="/api/vault/approvals/101"');
    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="off"');
    expect(html).toContain('value="api.example.com"');
    expect(html).toContain("Read the project list");
    expect(html).toContain("Only Planner can use it.");
    expect(html).toContain("Save and continue");
    expect(html).toContain("Save locked");
    expect(html).toContain(">Deny<");
    expect(html).not.toContain(">Approve<");
    expect(html).not.toContain("approval-warning");
  });

  it("warns on a secret card from a turn that read a page or didn't start with the owner (MIPI-116)", () => {
    const card = (untrustedRun: boolean, notFromOwner: boolean) =>
      render(6, {
        approvals: [
          {
            id: "102",
            conversationId: 7,
            tool: "vault_request_secret",
            summary: "Add a Vault secret",
            reason: "Review the policy.",
            arguments: "{}",
            secretRequest: {
              kind: "secret",
              purpose: "Read the project list",
              botId: 6,
              host: "api.example.com",
              methods: ["GET"],
              readOnly: true,
              untrustedRun,
              notFromOwner,
            },
          },
        ],
      });
    const tainted = card(true, false);
    expect(tainted).toContain("This chat read outside content");
    // The chat, not the turn (MIPI-122): the bot still sees the content.
    expect(tainted).toContain("the bot can still see it. A page can try to trick");
    // A warned card approves the one call, so it doesn't promise to remember the site.
    expect(tainted).not.toContain("counts as approving this site");
    expect(card(false, false)).toContain("counts as approving this site");
    expect(tainted).not.toContain("didn&#x27;t start with a message from you");
    const relayed = card(false, true);
    expect(relayed).not.toContain("This chat read outside content");
    expect(relayed).toMatch(/didn(&#x27;|')t start with a message from you/);
  });

  it("shows a login card with the site in full, a masked password, and the warnings", () => {
    const card = (
      untrustedRun: boolean,
      notFromOwner: boolean,
      site = "forum.example.com",
      methods: ("GET" | "POST")[] = ["GET", "POST"],
    ) =>
      render(6, {
        approvals: [
          {
            id: "102",
            conversationId: 7,
            tool: "vault_request_login",
            summary: `Sign in to ${site}`,
            reason: "Enter the username and password in this card.",
            arguments: "{}",
            secretRequest: {
              kind: "login",
              purpose: "Read my forum inbox",
              botId: 6,
              site,
              methods,
              untrustedRun,
              notFromOwner,
            },
          },
        ],
      });
    const html = card(false, false);
    expect(html).toContain('action="/api/vault/approvals/102"');
    expect(html).toContain('<code translate="no">forum.example.com</code>');
    expect(html).toContain('name="username"');
    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="off"');
    // Unticked by default: nothing is saved unless the owner asks.
    expect(html).toMatch(/Save to Vault<\/span><input type="checkbox" name="save"\/>/);
    expect(html).toContain("for this task only, at most 20 minutes");
    expect(html).toContain("Each later read and every change asks you first.");
    // The methods a saved login keeps are on the card, writes named as asking every time.
    expect(html).toContain("It asks to use the login for GET, POST; POST always asks you first.");
    expect(html).toContain("Read my forum inbox");
    expect(html).toContain("Planner");
    expect(html).toContain(">Sign in<");
    expect(html).toContain(">Deny<");
    expect(html).not.toContain(">Approve<");
    expect(html).not.toContain("outside content");
    expect(html).not.toContain("didn&#x27;t start with a message from you");
    const warned = card(true, true, "xn--bcher-kva.example");
    expect(warned).toContain("This chat read outside content");
    expect(warned).toContain("the bot can still see it. A page can try to trick");
    expect(warned).toContain("didn&#x27;t start with a message from you");
    expect(warned).toContain("international characters");
    expect(warned).toContain("signing in here approves no read");
    expect(warned).not.toContain("first read on this site");
    // A change the bot asked for can be unticked; a read can't.
    expect(html).toContain("May ask to make changes");
    expect(html).toMatch(
      /May ask to make changes \(POST\)<\/span><input type="checkbox" checked=""\/>/,
    );
    expect(html).not.toContain("May ask to make changes (GET)");
    expect(card(false, false, "forum.example.com", ["GET"])).not.toContain(
      "May ask to make changes",
    );
    expect(html).toContain("sign in once with this login");
    expect(card(true, false)).toContain("sign in once with this login");
    expect(warned).not.toContain("sign in once with this login");
    // Approval of one browser sign-in does not approve any HTTP changes.
    const writesOnly = card(false, false, "forum.example.com", ["POST"]);
    expect(writesOnly).toContain("Every change asks you first.");
    expect(writesOnly).not.toContain("first read");
  });

  it("lists a login card's read paths and says the sign-in covers only them (MIPI-119)", () => {
    const card = (untrustedRun: boolean) =>
      render(6, {
        approvals: [
          {
            id: "103",
            conversationId: 7,
            tool: "vault_request_login",
            summary: "Sign in to forum.example.com",
            reason: "Enter the username and password in this card.",
            arguments: "{}",
            secretRequest: {
              kind: "login",
              purpose: "Read my forum inbox",
              botId: 6,
              site: "forum.example.com",
              methods: ["GET"],
              readPaths: ["/inbox", "/messages/*"],
              untrustedRun,
              notFromOwner: false,
            },
          },
        ],
      });
    const html = card(false);
    expect(html).toContain("Allowed read paths");
    expect(html).toContain('<code translate="no">/inbox</code>');
    expect(html).toContain('<code translate="no">/messages/*</code>');
    expect(html).toContain("lets the bot read the paths above");
    expect(html).toContain("Any other read and every change asks you first.");
    expect(html).not.toContain("first read on this site");
    // A warned card still lists the paths, but approves no read.
    const warned = card(true);
    expect(warned).toContain("Allowed read paths");
    expect(warned).toContain("signing in here approves no read");
    expect(warned).not.toContain("lets the bot read the paths above");
  });

  it("shows what it waits on, with when it wakes", () => {
    const html = render(6);
    const waiting = html.match(/aria-labelledby="workbench-waiting">(.*?)<\/section>/)?.[1] ?? "";
    expect(waiting).toContain(">Reminder<");
    expect(waiting).toMatch(/Wakes /);
    expect(waiting).not.toContain("app.reminder");
    // Waiting work in a cobot says so too; the bot's own doesn't.
    expect(waiting.match(/class="ui-row workbench-card"/g)).toHaveLength(2);
    expect(waiting.match(/for a cobot/g)).toHaveLength(1);
  });

  it("lists the other bots with their state, and links each to its own Workbench", () => {
    const html = render(6);
    const others = html.match(/aria-labelledby="workbench-others">(.*?)<\/section>/)?.[1] ?? "";
    expect(others).toMatch(
      /href="\?conversation=4&amp;space=workbench".*<strong>MiPi<\/strong><span>Asleep<\/span>/,
    );
    expect(others).toMatch(/<strong>Reader<\/strong><span>Working · new messages<\/span>/);
    expect(others).not.toContain("Planner");
  });

  it("says plainly when nothing runs, and leaves out an empty Waiting", () => {
    const html = render(4, { tools: [] });
    expect(html).toContain("Nothing running. MiPi is asleep.");
    expect(html).not.toContain("workbench-waiting");
  });

  it("offers Stop on the bot's own runs and its cobots', never a helper's (MIPI-130)", () => {
    const running = (html: string) =>
      html.match(/aria-labelledby="workbench-running">(.*?)<\/section>/)?.[1] ?? "";
    // Without run.control there is no Stop at all.
    expect(running(render(6))).not.toContain(">Stop<");
    const stops: number[] = [];
    const helperRunning = {
      tasks: {
        ...graph.tasks,
        "4": task(4, "pi.generation", 8, { status: "running", phase: "generate" }),
      },
    } as unknown as TaskGraph;
    const html = running(
      render(6, {
        graph: helperRunning,
        onStop: (conversationId) => stops.push(conversationId),
      }),
    );
    expect(html.match(/workbench-card--running/g)).toHaveLength(3);
    // Planner's own run and its cobot's: two Stops; the helper's run has none.
    expect(html.match(/<span class="ui-pill-text">Stop<\/span>/g)).toHaveLength(2);
  });

  it("offers no Stop in a conversation it doesn't list, or an archived one (MIPI-130 review)", () => {
    // A helper's conversation the bots list doesn't carry: its task reaches Planner through its owner, Planner's run.
    const unlisted = task(7, "pi.generation", 10, { status: "running", phase: "generate" }, 1);
    expect(canStop(conversations, unlisted as never)).toBe(false);
    const own = task(1, "pi.generation", 6, { status: "running", phase: "generate" });
    expect(canStop(conversations, own as never)).toBe(true);
    const archived = conversations.map((summary) =>
      summary.id === 7 ? { ...summary, archivedAt: 1 } : summary,
    );
    expect(canStop(archived, task(3, "pi.generation", 7, {}) as never)).toBe(false);
    expect(canStop(conversations, task(4, "pi.generation", 8, {}) as never)).toBe(false);

    const withUnlisted = {
      tasks: { "1": own, "7": unlisted },
    } as unknown as TaskGraph;
    const html = render(6, { graph: withUnlisted, onStop: () => {} });
    expect(html.match(/workbench-card--running/g)).toHaveLength(2);
    expect(html.match(/<span class="ui-pill-text">Stop<\/span>/g)).toHaveLength(1);
  });

  it("says Stopping… once a stop is asked, until the run ends", () => {
    const stopping = {
      tasks: {
        "1": {
          ...task(1, "pi.generation", 6, { status: "running", phase: "generate" }),
          abortRequested: true,
        },
      },
    } as unknown as TaskGraph;
    const html = render(6, { graph: stopping, onStop: () => {} });
    expect(html).toContain('role="status">Stopping…</span>');
    expect(html).not.toContain(">Stop<");
  });

  it("says Stopping… for a Stop pressed anywhere else (MIPI-178)", () => {
    const html = render(6, { onStop: () => {}, stopping: new Set([7]) });
    // Planner's cobot is stopping; Planner's own run still offers Stop.
    expect(html.match(/>Stopping…</g)).toHaveLength(1);
    expect(html.match(/<span class="ui-pill-text">Stop<\/span>/g)).toHaveLength(1);
  });

  it("says how long a task has run, briefly", () => {
    expect(durationText(4_000)).toBe("4s");
    expect(durationText(3 * 60_000 + 5_000)).toBe("3m");
    expect(durationText(65 * 60_000)).toBe("1h 5m");
    expect(durationText(-10)).toBe("0s");
  });

  it("shows Activity | Browser only where the agent has a browser, with a dot when the browser needs the owner (MIPI-118 PR 3c)", () => {
    expect(render(6)).not.toContain('role="tablist"');
    const browser = (view: "activity" | "browser") => ({
      view,
      onView: () => {},
      panel: createElement("p", { className: "panel-marker" }, "the browser panel"),
    });
    const activity = render(6, { browser: browser("activity") });
    expect(activity).toContain('role="tablist"');
    expect(activity).toMatch(/aria-selected="true"[^>]*>Activity</);
    expect(activity).toContain("Running now");
    expect(activity).not.toContain("the browser panel");
    const shown = render(6, {
      browser: browser("browser"),
      approvals: [
        {
          id: "3",
          conversationId: 6,
          tool: "browser_ask_owner",
          summary: "s",
          reason: "r",
          arguments: "{}",
          browserRequest: { kind: "takeover", site: "example.com", reason: "sign in" },
        },
      ],
    });
    expect(shown).toContain("the browser panel");
    expect(shown).not.toContain("Running now");
    expect(shown).toMatch(/Browser<span class="ui-dot ui-dot--waiting" aria-label="needs you">/);
  });

  it("shows the Browser's dot for another bot's card too: it is the owner's one browser (review)", () => {
    const shown = render(6, {
      browser: {
        view: "activity",
        onView: () => {},
        panel: createElement("p", {}, "the browser panel"),
      },
      approvals: [
        {
          id: "4",
          conversationId: 9,
          tool: "browser_ask_owner",
          summary: "s",
          reason: "r",
          arguments: "{}",
          browserRequest: { kind: "takeover", site: "example.com", reason: "sign in" },
        },
      ],
    });
    expect(shown).toMatch(/Browser<span class="ui-dot ui-dot--waiting" aria-label="needs you">/);
  });
});
