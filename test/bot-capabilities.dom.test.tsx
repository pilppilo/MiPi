/** "What it can do" (MIPI-228), and the one status a bot's row shows. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Asker } from "../src/agent/feature-status.ts";
import { BotCapabilities, computersOff } from "../src/client/BotCapabilities.tsx";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";
import { BotStatus } from "../src/client/Sidebar.tsx";
import { computersStatus } from "../src/extensions/optional/computers/status.ts";
import type { ConversationSummary } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

afterEach(cleanup);

const show = (tools: unknown, onOpen?: () => void) =>
  mount(
    <BotCapabilities
      conversation={{ agent: { tools } } as unknown as ConversationSnapshot}
      options={undefined}
      off={onOpen === undefined ? [] : [{ label: "your computers", onOpen }]}
    />,
  ).host;

describe("what a bot can do", () => {
  it("is closed at first with a line that says it, then groups, then their tools", () => {
    const host = show([
      "web_search",
      "remember",
      "schedule",
      "vault_list",
      "plug_call",
      "create_cobot",
      "brand_new_tool",
    ]);
    const box = host.querySelector("details")!;
    expect(box.open).toBe(false);
    expect(box.querySelector("summary small")?.textContent).toBe(
      "Web, memory, reminders, logins, 3 more",
    );
    const rows = [...host.querySelectorAll<HTMLDetailsElement>(".can-do-row")];
    expect(rows.map((row) => row.querySelector("summary > span")?.firstChild?.textContent)).toEqual(
      [
        "Search and read the web",
        "Remember things",
        "Remind you",
        "Use your logins",
        "Use connected services",
        "Make cobots",
        "Other tools",
      ],
    );
    expect(rows.every((row) => !row.open)).toBe(true);
    expect(rows.at(-1)?.querySelector("li")?.textContent).toContain("Brand new tool");
    expect(host.textContent).not.toContain("Off:");
  });

  it("says a bot with no tools only chats, and what a list it can't see leaves out", () => {
    expect(show([]).textContent).toBe("What it can doOnly chats");
    expect(show({ remove: ["remember"] }).textContent).toContain(
      "The usual tools, except Remember",
    );
    expect(show(undefined).textContent).toContain("The usual tools");
  });

  it("names what is off, and leads to its setting", () => {
    const onOpen = vi.fn();
    const host = show(["remember"], onOpen);
    expect(host.querySelector(".can-do-off")?.textContent).toContain("Off: your computers");
    click(host.querySelector('button[aria-label="Set up your computers"]')!);
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("knows whose computers are off: a cobot has its bot's, a side chat none", () => {
    const on: ConversationSummary = { id: 2, kind: "bot", name: "Code", toolGroups: ["computers"] };
    const off: ConversationSummary = { id: 3, kind: "bot", name: "Money" };
    const all = [on, off];
    const both = new Set(["computers", "bot.toolGroups"]);
    const says = (summary: ConversationSummary, capabilities = both) =>
      computersOff(summary, all, capabilities);
    expect(says(on)).toBe(false);
    expect(says(off)).toBe(true);
    expect(says({ id: 4, kind: "cobot", bot: 2 })).toBe(false);
    expect(says({ id: 5, kind: "cobot", bot: 3 })).toBe(true);
    expect(says({ id: 6, kind: "chat" })).toBe(false);
    expect(says({ ...off, profile: "empty" })).toBe(false);
    expect(says(off, new Set(["bot.toolGroups"]))).toBe(false);
  });

  it("says the same of a bot's own switch as the lookup a bot makes, which knows the main one too (MIPI-237)", async () => {
    const capabilities = new Set(["computers", "bot.toolGroups"]);
    const bot = (toolGroups: readonly string[]) =>
      ({ id: 2, kind: "bot", profile: "default", toolGroups }) as unknown as ConversationSummary;
    for (const toolGroups of [[], ["computers"]]) {
      const holder = bot(toolGroups);
      const cobot = { id: 3, kind: "cobot", profile: "default", bot: 2 } as never;
      const askers: readonly (readonly [ConversationSummary, Asker])[] = [
        [holder, { kind: "bot", id: 2, name: "Research", toolGroups }],
        [
          { ...holder, kind: "main" },
          { kind: "main", id: 2, name: "MiPi", toolGroups },
        ],
        [cobot, { kind: "cobot", bot: { id: 2, name: "Research" }, toolGroups }],
      ];
      for (const [summary, asker] of askers) {
        const settings = computersOff(summary, [holder], capabilities);
        for (const enabled of [true, false]) {
          const { state, detail } = computersStatus(asker, { kind: "ready", enabled });
          expect(/the switch for \w+ under/u.test(detail), `${asker.kind} ${enabled}`).toBe(
            settings,
          );
          // The main switch counts too, and only the lookup says so.
          expect(state).toBe(enabled && !settings ? "on" : "off");
        }
      }
    }
    // A chat that acts for no bot has no switch, in Settings or here.
    const side = { id: 4, kind: "chat", profile: "default" } as unknown as ConversationSummary;
    expect(computersOff(side, [], capabilities)).toBe(false);
    expect(computersStatus({ kind: "chat" }, { kind: "ready", enabled: true }).state).toBe(
      "not for this chat",
    );
  });
});

it("shows one status for a bot, the most pressing: only Needs you is a word", () => {
  const says = (
    approval: boolean,
    activity: "running" | "waiting" | undefined,
    unread: boolean,
  ) => {
    const { host } = mount(<BotStatus approval={approval} activity={activity} unread={unread} />);
    return host.textContent || host.firstElementChild?.getAttribute("aria-label");
  };
  expect(says(true, "running", true)).toBe("Needs you");
  expect(says(false, "running", true)).toBe("Working");
  expect(says(false, "waiting", false)).toBe("Waiting");
  expect(says(false, undefined, true)).toBe("Unread");
  expect(says(false, undefined, false)).toBeUndefined();
});
