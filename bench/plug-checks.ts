/**
 * What a build does with a plug when things aren't smooth (MIPI-270): `pnpm bench plugs`. Each check runs against both
 * builds, on servers of its own, and reads what was sent from the servers. Nothing here is a speed verdict; a time is
 * given only where MiPi waits for something. `problems` are broken rules, `facts` are what to compare.
 */
import { type BenchCase, CASES, type ToolStep } from "./cases.ts";
import {
  type CallMood,
  PlugServer,
  type PlugServerOptions,
  READ_TOOL,
  WRITE_TOOL,
} from "./plug-server.ts";
import { openSession } from "./session.ts";

type Session = Awaited<ReturnType<typeof openSession>>;
export type Finding = {
  readonly check: string;
  readonly problems: readonly string[];
  readonly facts: Readonly<Record<string, string | number>>;
};
type Found = Omit<Finding, "check">;

const KEY = "checked-key-0123456789abcdefghij";
const step = (plug: string, tool = READ_TOOL, plant = "beans"): ToolStep => ({
  name: "plug_call",
  arguments: { plug, tool, arguments: { plant } },
});
/** "initialize 200, tools/list 200 ×3" */
export const told = (wire: readonly string[]): string => {
  const runs: { text: string; count: number }[] = [];
  for (const text of wire) {
    const last = runs.at(-1);
    if (last?.text === text) last.count += 1;
    else runs.push({ text, count: 1 });
  }
  return (
    runs.map(({ text, count }) => (count === 1 ? text : `${text} ×${count}`)).join(", ") ||
    "nothing"
  );
};
const unless = (fine: boolean, problem: string): string[] => (fine ? [] : [problem]);
const count = (wire: readonly string[], method: string): number =>
  wire.filter((one) => one.startsWith(`${method} `)).length;
const seconds = (ms: number): number => Math.round(ms / 100) / 10;

let made = 0;
/** A plug on a server of its own, its tools listed unless `list` is false. */
async function plugOn(
  session: Session,
  options: Omit<PlugServerOptions, "host"> = {},
  list = true,
): Promise<{ readonly name: string; readonly id: string; readonly server: PlugServer }> {
  made += 1;
  const name = `Check ${made}`;
  const server = new PlugServer({ ...options, host: `check-${made}.bench.example` });
  const id = await session.addPlug(name, server);
  if (list) {
    const answer = await session.listPlug(id);
    if (!answer.ok) throw new Error(`Listing its tools: ${answer.status} ${await answer.text()}`);
  }
  return { name, id, server };
}

/** Connects to a kind of server, reads its tools and calls one twice. */
const connect =
  (options: Omit<PlugServerOptions, "host">, mustWork = true) =>
  async (session: Session): Promise<Found> => {
    const { name, id, server } = await plugOn(session, options, false);
    const listed = await session.listPlug(id);
    const wire = server.wire();
    if (!listed.ok) {
      const { error } = (await listed.json()) as { error: string };
      return {
        problems: unless(!mustWork, "it didn't connect"),
        facts: { connect: told(wire), answer: error },
      };
    }
    const { protocolVersion } = (await listed.json()) as { protocolVersion: string };
    const from = server.seen.length;
    const { stored } = await session.probe([[step(name)], [step(name)]]);
    return {
      problems: [
        ...unless(
          server.worked.length === 2,
          `${server.worked.length} calls did their work, expected 2`,
        ),
        ...unless(stored.toolErrors.length === 0, `a call failed: ${stored.toolTexts.join(" ")}`),
      ],
      facts: {
        connect: told(wire),
        "two calls": told(server.wire(from)),
        protocol: protocolVersion,
      },
    };
  };

const paged =
  (pages: number, expected: number, more: boolean) =>
  async (session: Session): Promise<Found> => {
    const { id, server } = await plugOn(session, { pages }, false);
    const answer = (await (await session.listPlug(id)).json()) as {
      tools: unknown[];
      more: boolean;
    };
    return {
      problems: [
        ...unless(
          answer.tools.length === expected,
          `${answer.tools.length} tools, expected ${expected}`,
        ),
        ...unless(answer.more === more, `said more: ${answer.more}`),
      ],
      facts: { "list requests": count(server.wire(), "tools/list"), tools: answer.tools.length },
    };
  };

/** A change that is made but whose answer never arrives as it should: it must go out once, and the bot must hear of it. */
const uncertain =
  (mood: CallMood) =>
  async (session: Session): Promise<Found> => {
    const { name, server } = await plugOn(session);
    server.mood = mood;
    const from = server.seen.length;
    const { stored, toolMs, failure } = await session.probe([[step(name, WRITE_TOOL)]]);
    return {
      problems: [
        ...unless(server.worked.length === 1, `the change was made ${server.worked.length} times`),
        ...unless(stored.toolErrors.length === 1, "the bot wasn't told that it failed"),
        ...unless(failure === undefined, failure ?? ""),
      ],
      facts: {
        sent: told(server.wire(from)),
        "the bot reads": stored.toolTexts[0] ?? "nothing",
        "waited, s": seconds(toolMs ?? 0),
      },
    };
  };

const PROOF = {
  "connect, sessions, 2025-11-25": connect({}),
  "connect, no sessions, 2025-11-25": connect({ sessions: false }),
  // A gap, not a broken rule: MiPi's own client never claimed the newest protocol.
  "connect, 2026-07-28 only": connect({ speaks: "2026" }, false),
  "connect, both protocols": connect({ speaks: "both" }),
  "tool list of 3 pages": paged(3, 4, false),
  "tool list of 12 pages, 10 read": paged(12, 11, true),
  "session forgotten before a change": async (session: Session): Promise<Found> => {
    const { name, server } = await plugOn(session);
    server.forget();
    const from = server.seen.length;
    const { stored } = await session.probe([[step(name, WRITE_TOOL)]]);
    return {
      problems: [
        ...unless(server.worked.length === 1, `the change was made ${server.worked.length} times`),
        ...unless(stored.toolErrors.length === 0, "the call failed"),
      ],
      facts: { sent: told(server.wire(from)) },
    };
  },
  "three calls at once, session forgotten": async (session: Session): Promise<Found> => {
    const { name, server } = await plugOn(session);
    server.forget();
    const from = server.seen.length;
    const { stored } = await session.probe([
      [
        step(name, READ_TOOL, "beans"),
        step(name, READ_TOOL, "roses"),
        step(name, READ_TOOL, "herbs"),
      ],
    ]);
    const wire = server.wire(from);
    return {
      problems: [
        ...unless(
          server.worked.length === 3,
          `${server.worked.length} calls did their work, expected 3`,
        ),
        ...unless(stored.toolErrors.length === 0, `failed: ${stored.toolTexts.join(" ")}`),
      ],
      facts: { handshakes: count(wire, "initialize"), requests: wire.length },
    };
  },
  "change made, then 502": uncertain("work-then-502"),
  "change made, then the connection breaks": uncertain("work-then-break"),
  "change made, then no answer": uncertain("work-then-hang"),
  "handshake never answered": async (session: Session): Promise<Found> => {
    const { id, server } = await plugOn(session, {}, false);
    server.hangHandshake = true;
    const at = performance.now();
    const answer = await session.listPlug(id);
    const waited = performance.now() - at;
    return {
      problems: unless(!answer.ok, "it said that it listed the tools"),
      facts: {
        "gave up after, s": seconds(waited),
        answer: ((await answer.json()) as { error: string }).error,
      },
    };
  },
  "answer in a stream that stays open": async (session: Session): Promise<Found> => {
    const { name, server } = await plugOn(session);
    server.mood = "answer-stream-stays-open";
    const { stored, toolMs } = await session.probe([[step(name)]]);
    return {
      problems: unless(
        server.worked.length === 1,
        `the call was made ${server.worked.length} times`,
      ),
      facts: {
        "waited, s": seconds(toolMs ?? 0),
        "the bot reads": stored.toolTexts[0] ?? "nothing",
      },
    };
  },
  "answer of about 3 MB": async (session: Session): Promise<Found> => {
    const { name, server } = await plugOn(session, { structuredBytes: 3_000_000 });
    const { stored } = await session.probe([[step(name)]]);
    return {
      problems: unless(
        stored.toolTexts[0]?.includes(server.worked[0] ?? "-") === true &&
          stored.toolErrors.length === 0,
        `the answer didn't arrive: ${stored.toolTexts[0]}`,
      ),
      facts: {},
    };
  },
  "answer of about 6 MB, over the 4 MiB cap": async (session: Session): Promise<Found> => {
    const { name } = await plugOn(session, { structuredBytes: 6_000_000 });
    const { stored } = await session.probe([[step(name)]]);
    return {
      problems: unless(stored.toolErrors.length === 1, "it was let through"),
      facts: { "the bot reads": stored.toolTexts[0] ?? "nothing" },
    };
  },
  "Vault key: sent every time, scrubbed when echoed": async (session: Session): Promise<Found> => {
    const { name, server } = await plugOn(session, { auth: { kind: "key", key: KEY } });
    server.mood = "echo-credential";
    const heard = session.listen();
    const from = server.seen.length;
    const { stored } = await session.probe([[step(name)]]);
    const leak = (texts: readonly string[]) => texts.some((text) => text.includes(KEY));
    return {
      problems: [
        ...unless(server.worked.length === 1, "the call didn't go through"),
        ...unless(heard.model.length > 0 && heard.browser.length > 0, "nothing was listened to"),
        ...unless(!leak(heard.model), "the model was sent the key"),
        ...unless(!leak([...heard.browser, ...stored.toolTexts]), "the chat holds the key"),
      ],
      facts: { sent: told(server.wire(from)) },
    };
  },
  "redirect to another host": async (session: Session): Promise<Found> => {
    const { name, server } = await plugOn(session, { auth: { kind: "key", key: KEY } });
    server.mood = "redirect";
    const { stored } = await session.probe([[step(name, WRITE_TOOL)]]);
    return {
      problems: [
        ...unless(session.trapped.length === 0, "it followed the redirect"),
        ...unless(stored.toolErrors.length === 1, "the bot wasn't told"),
      ],
      facts: { "the bot reads": stored.toolTexts[0] ?? "nothing" },
    };
  },
  "OAuth: sign in, call, renew": async (session: Session): Promise<Found> => {
    const { name, id, server } = await plugOn(session, { auth: { kind: "oauth" } }, false);
    const heard = session.listen();
    const started = await session.owner("POST", `/api/plugs/${id}/oauth/start`, {});
    if (!started.ok) throw new Error(`Starting the sign-in: ${await started.text()}`);
    const discovery = server.wire();
    const link = new URL(((await started.json()) as { authorizeUrl: string }).authorizeUrl);
    const back = new URL(link.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", "bench-code");
    back.searchParams.set("state", link.searchParams.get("state")!);
    let from = server.seen.length;
    const returned = await session.owner("GET", back.pathname + back.search);
    const signedIn = server.wire(from);
    // The token ends early: one 401, one renewal, the call again.
    server.revoke();
    from = server.seen.length;
    const renewed = await session.probe([[step(name)]]);
    const renewal = server.wire(from);
    // Two calls that find it gone together must not spend the refresh token twice.
    server.revoke();
    from = server.seen.length;
    const pair = await session.probe([
      [step(name, READ_TOOL, "roses"), step(name, READ_TOOL, "herbs")],
    ]);
    const pairWire = server.wire(from);
    // The server refuses for good.
    server.revoke();
    server.refuseRefresh = true;
    const refused = await session.probe([[step(name)]]);
    const texts = [...heard.model, ...heard.browser, returned.headers.get("Location") ?? ""];
    return {
      problems: [
        ...unless(
          link.searchParams.get("code_challenge_method") === "S256",
          "the link has no S256",
        ),
        ...unless(
          returned.headers.get("Location")?.includes("oauth=ok") === true,
          "the sign-in failed",
        ),
        ...unless(
          renewed.stored.toolErrors.length === 0,
          `no renewal: ${renewed.stored.toolTexts[0]}`,
        ),
        ...unless(count(renewal, "POST auth/token") === 1, "it didn't renew exactly once"),
        ...unless(
          pair.stored.toolErrors.length === 0,
          `two calls: ${pair.stored.toolTexts.join(" ")}`,
        ),
        ...unless(count(pairWire, "POST auth/token") === 1, "two calls didn't share one renewal"),
        ...unless(refused.stored.toolErrors.length === 1, "a refused renewal didn't stop the call"),
        ...unless(
          !server.tokens.some((token) => texts.some((text) => text.includes(token))),
          "a token reached the model or the browser",
        ),
      ],
      facts: {
        "find and register": told(discovery),
        "come back": told(signedIn),
        renew: told(renewal),
        "two at once": told(pairWire),
      },
    };
  },
} satisfies Record<string, (session: Session) => Promise<Found>>;

/** How `cli.ts` hands a build to the process that checks it, and that process its findings. */
export type CheckSpec = { readonly dist: string; readonly out: string };

/** Every check against one build. A server that got anything but a `POST`, or a request it objects to, fails its check. */
export async function checkPlugs(dist: string): Promise<Finding[]> {
  made = 0;
  const session = await openSession(dist, CASES["garden-plain"] as BenchCase, { kind: "none" });
  const findings: Finding[] = [];
  try {
    for (const [check, run] of Object.entries(PROOF)) {
      const before = session.servers.length;
      let found: Found;
      try {
        found = await run(session);
      } catch (error) {
        found = { problems: [`the check failed: ${(error as Error).message}`], facts: {} };
      }
      const objections = session.servers
        .slice(before)
        .flatMap(({ seen }) => seen.flatMap(({ problem }) => problem ?? []));
      findings.push({ check, ...found, problems: [...found.problems, ...new Set(objections)] });
      console.error(`  ${check}`);
    }
    // Long after every call: nothing may have asked for a listening stream, or gone on by itself.
    const seen = () => session.servers.reduce((sum, server) => sum + server.seen.length, 0);
    const before = seen();
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const gets = session.servers.flatMap(({ seen: all }) =>
      all.filter(({ http, path }) => path === "/mcp" && http !== "POST"),
    );
    findings.push({
      check: "after every call: no listening stream, nothing sent for 5 s",
      problems: [
        ...unless(gets.length === 0, `${gets.length} requests that weren't POST`),
        ...unless(seen() === before, `${seen() - before} more requests`),
      ],
      facts: {},
    });
  } finally {
    await session.close();
  }
  return findings;
}

const cell = ({ problems, facts }: Finding): string =>
  [
    problems.length === 0 ? "ok" : `**${problems.join("; ")}**`,
    ...Object.entries(facts).map(([name, value]) => `${name}: ${value}`),
  ]
    .join("<br>")
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ");

export const renderFindings = (
  base: { readonly name: string; readonly findings: readonly Finding[] },
  head: { readonly name: string; readonly findings: readonly Finding[] },
): string =>
  [
    `| Check | ${base.name} | ${head.name} |`,
    "| --- | --- | --- |",
    ...base.findings.map(
      (finding, i) => `| ${finding.check} | ${cell(finding)} | ${cell(head.findings[i]!)} |`,
    ),
    "",
  ].join("\n");
