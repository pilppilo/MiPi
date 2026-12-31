/**
 * Whether plugs survive an upgrade and a rollback (MIPI-279): `pnpm bench upgrade`. One stored database goes through
 * base, head, base and head again, on mock services, with nobody at the keyboard. After each swap every plug is called
 * before anything is refreshed or signed in to again, since either would hide a sign-in that didn't come along.
 */
import { type BenchCase, CASES, type ToolStep } from "./cases.ts";
import { told } from "./plug-checks.ts";
import { PlugServer, type PlugServerOptions, READ_TOOL } from "./plug-server.ts";
import { openSession } from "./session.ts";

export type UpgradeStep = {
  readonly phase: string;
  readonly step: string;
  /** Broken rules. Empty: it passed. */
  readonly problems: readonly string[];
  /** What to read beside it: the requests a service got, or what differs between the builds without being wrong. */
  readonly note: string;
};
type Found = { readonly problems: readonly string[]; readonly note?: string };
type Plug = { readonly name: string; id: string; readonly server: PlugServer };

/** How `cli.ts` hands the builds to the process that checks them. */
export type UpgradeSpec = {
  readonly base: string;
  readonly head: string;
  /** Head's data can't be read by base, and says so in its changeset: going back is left out. */
  readonly oneWay: boolean;
  readonly out: string;
};

const KEY = "upgrade-key-0123456789abcdefghij";
/** MiPi renews a token in its last minute, so one of 62 seconds is due 2 seconds after it was given. */
const SHORT_LIFE = 62;
const DUE_MS = 2_500;

const unless = (fine: boolean, problem: string): string[] => (fine ? [] : [problem]);
const count = (wire: readonly string[], method: string): number =>
  wire.filter((one) => one.startsWith(`${method} `)).length;

/** Any of `secrets` in what the model, the browser or the report was given, by where it was. Never the secret itself. */
export const leaksOf = (
  secrets: readonly string[],
  places: Readonly<Record<string, readonly string[]>>,
): string[] =>
  Object.entries(places).flatMap(([place, texts]) =>
    secrets.some((secret) => texts.some((text) => text.includes(secret)))
      ? [`${place} got a key or a token`]
      : [],
  );

export async function checkUpgrade({
  base,
  head,
  oneWay,
}: Omit<UpgradeSpec, "out">): Promise<UpgradeStep[]> {
  const session = await openSession(base, CASES["garden-plain"] as BenchCase, { kind: "none" });
  const heard = session.listen();
  const steps: UpgradeStep[] = [];
  const plugs: Plug[] = [];
  let phase = "1. base";

  /** Runs one step. One that throws failed, and the next still runs. */
  const check = async (step: string, run: () => Promise<Found>): Promise<void> => {
    let found: Found;
    try {
      found = await run();
    } catch (error) {
      found = { problems: [`it broke off: ${(error as Error).message}`] };
    }
    steps.push({ phase, step, problems: found.problems, note: found.note ?? "" });
    console.error(`  ${found.problems.length === 0 ? "ok  " : "FAIL"} ${phase}: ${step}`);
  };

  const add = async (name: string, options: Omit<PlugServerOptions, "host">): Promise<Plug> => {
    const server = new PlugServer({ ...options, host: `${name}.bench.example` });
    const plug: Plug = { name, id: await session.addPlug(name, server), server };
    plugs.push(plug);
    return plug;
  };
  const listTools = (plug: Plug) =>
    check(`${plug.name}: list its tools`, async () => {
      const answer = await session.listPlug(plug.id);
      return { problems: unless(answer.ok, `refused: ${answer.ok ? "" : await answer.text()}`) };
    });

  const reading = (plug: string): ToolStep => ({
    name: "plug_call",
    arguments: { plug, tool: READ_TOOL, arguments: { plant: "beans" } },
  });
  /** The bot reads from the plug once. `renewals`: how often the service must be asked for a new token on the way. */
  const read = async (plug: Plug, renewals = 0): Promise<Found> => {
    const from = plug.server.seen.length;
    const worked = plug.server.worked.length;
    const { stored, failure } = await session.probe([[reading(plug.name)]]);
    const wire = plug.server.wire(from);
    const said = plug.server.worked.at(-1);
    return {
      problems: [
        ...unless(failure === undefined, failure ?? ""),
        ...unless(
          stored.toolErrors.length === 0,
          `the bot was told: ${stored.toolTexts.join(" ") || "nothing"}`,
        ),
        ...unless(
          plug.server.worked.length === worked + 1,
          `the service did ${plug.server.worked.length - worked} calls, expected 1`,
        ),
        ...unless(
          said !== undefined && stored.toolTexts.some((text) => text.includes(said)),
          "the bot didn't read the service's answer",
        ),
        ...unless(
          count(wire, "POST auth/token") === renewals,
          `${count(wire, "POST auth/token")} renewals, expected ${renewals}`,
        ),
      ],
      note: told(wire),
    };
  };
  const call = (plug: Plug, what = "call") => check(`${plug.name}: ${what}`, () => read(plug));

  /** The address a browser comes back to from the service's page. */
  const returnTo = (authorizeUrl: string, answer: Readonly<Record<string, string>>): string => {
    const link = new URL(authorizeUrl);
    const back = new URL(link.searchParams.get("redirect_uri")!);
    for (const [name, value] of Object.entries(answer)) back.searchParams.set(name, value);
    back.searchParams.set("state", link.searchParams.get("state")!);
    return back.pathname + back.search;
  };
  const CONSENT = { code: "bench-code" };
  const REFUSAL = { error: "access_denied" };
  const comeBack = async (path: string): Promise<string> =>
    (await session.owner("GET", path)).headers.get("Location") ?? "nowhere";
  const start = async (plug: Plug): Promise<string> => {
    const answer = await session.owner("POST", `/api/plugs/${plug.id}/oauth/start`, {});
    if (!answer.ok) throw new Error(`starting the sign-in: ${await answer.text()}`);
    return ((await answer.json()) as { authorizeUrl: string }).authorizeUrl;
  };
  const signIn = (plug: Plug, what = "sign in") =>
    check(`${plug.name}: ${what}`, async () => {
      const path = returnTo(await start(plug), CONSENT);
      const first = await comeBack(path);
      const again = await comeBack(path);
      return {
        problems: [
          ...unless(first.includes("oauth=ok"), `it ended at ${first}`),
          ...unless(again.includes("reason=expired"), "the same return worked twice"),
        ],
      };
    });

  type Listed = {
    readonly name: string;
    readonly id: string;
    readonly toolCount: number;
    readonly auth: { readonly kind: string };
    readonly oauth?: { readonly status: string };
  };
  const settings = async (): Promise<readonly Listed[]> =>
    ((await (await session.owner("GET", "/api/plugs")).json()) as { plugs: Listed[] }).plugs;
  const statuses = () =>
    check("Settings shows every plug connected, with its tools", async () => {
      const listed = await settings();
      return {
        problems: plugs.flatMap(({ name }) => {
          const row = listed.find((one) => one.name === name);
          return row === undefined
            ? [`${name} is gone`]
            : [
                ...unless(row.toolCount > 0, `${name} has no tools`),
                ...unless(
                  row.oauth === undefined || row.oauth.status === "connected",
                  `${name} shows ${row.oauth?.status}`,
                ),
              ];
        }),
      };
    });

  /** A token that ends by itself is renewed before the call, once, with no 401 on the way. */
  const renewByClock = (plug: Plug) =>
    check(`${plug.name}: the token ran out, renewed before the call`, async () => {
      const found = await read(plug, 1);
      return {
        ...found,
        problems: [
          ...found.problems,
          ...unless(!(found.note ?? "").includes("401"), "it called with the old token first"),
        ],
      };
    });
  /** A token the service ended early is renewed after its 401. */
  const renewAfterRefusal = (plug: Plug) =>
    check(`${plug.name}: the service ended the token, renewed after its 401`, () => {
      plug.server.revoke();
      return read(plug, 1);
    });
  const cancel = (plug: Plug) =>
    check(`${plug.name}: a cancelled sign-in keeps the one it had`, async () => {
      const path = returnTo(await start(plug), REFUSAL);
      const first = await comeBack(path);
      const late = await comeBack(path.replace("error=access_denied", "code=bench-code"));
      const after = await read(plug);
      return {
        problems: [
          ...unless(first.includes("reason=denied"), `it ended at ${first}`),
          ...unless(late.includes("reason=expired"), "the cancelled sign-in could still be used"),
          ...after.problems,
        ],
        ...(after.note === undefined ? {} : { note: after.note }),
      };
    });

  /** The bot removes the plug and adds it again by its address, each on one card, as the owner would ask it to. */
  const replaceInChat = (plug: Plug) =>
    check(`${plug.name}: removed and added again from chat`, async () => {
      const signsIn = plug.server.options.auth?.kind === "oauth";
      const removed = await session.probe(
        [[{ name: "plug_remove", arguments: { plug: plug.name } }]],
        {
          approve: true,
        },
      );
      const gone = !(await settings()).some(({ name }) => name === plug.name);
      const added = await session.probe(
        [[{ name: "plug_add", arguments: { name: plug.name, url: plug.server.url } }]],
        { approve: true },
      );
      const said = added.stored.toolTexts.join(" ");
      const problems = [
        ...unless(removed.approved === 1, `removing it showed ${removed.approved} cards`),
        ...unless(gone, `it wasn't removed: ${removed.stored.toolTexts.join(" ")}`),
        ...unless(added.approved === 1, `adding it showed ${added.approved} cards`),
        ...unless(added.stored.toolErrors.length === 0, `it wasn't added: ${said}`),
      ];
      const row = (await settings()).find(({ name }) => name === plug.name);
      if (problems.length > 0 || row === undefined)
        return { problems: [...problems, ...unless(row !== undefined, "it isn't in Settings")] };
      plug.id = row.id;
      if (signsIn) {
        const link = /https:\/\/\S+\/authorize\?[^\s)>\]"]+/.exec(said)?.[0];
        if (link === undefined) return { problems: ["the bot got no link to send"] };
        const { result, stored } = await session.overhear(() => comeBack(returnTo(link, CONSENT)));
        problems.push(
          ...unless(result.includes("oauth=ok"), `the sign-in ended at ${result}`),
          ...unless(
            stored.questions.some((text) => text.includes(READ_TOOL)),
            "the chat wasn't told which tools it found",
          ),
        );
      }
      const after = await read(plug);
      return {
        problems: [
          ...problems,
          ...unless(
            row.auth.kind === (signsIn ? "oauth" : "none"),
            `it signs in with ${row.auth.kind}`,
          ),
          ...after.problems,
        ],
        ...(after.note === undefined ? {} : { note: after.note }),
      };
    });

  const swap = async (name: string, dist: string): Promise<void> => {
    phase = name;
    await session.swap(dist);
  };
  const firstCalls = async (among: readonly Plug[]) => {
    await statuses();
    for (const plug of among) await call(plug, "first call, nothing refreshed or signed in to");
  };

  try {
    const open = await add("public", {});
    const key = await add("vault-key", { auth: { kind: "key", key: KEY } });
    const oauth = await add("oauth", { auth: { kind: "oauth" } });
    const both = await add("both-protocols", { speaks: "both" });
    const short = await add("oauth-short", { auth: { kind: "oauth" } });
    short.server.tokenLife = SHORT_LIFE;
    const lasting = [open, key, oauth, both];
    for (const plug of [open, key, both]) await listTools(plug);
    for (const plug of [oauth, short]) await signIn(plug);
    for (const plug of lasting) await call(plug);
    await statuses();

    await new Promise((resolve) => setTimeout(resolve, DUE_MS));
    await swap("2. head", head);
    await firstCalls(lasting);
    await renewByClock(short);
    await renewAfterRefusal(oauth);
    await cancel(oauth);
    for (const plug of lasting) await listTools(plug);
    await signIn(oauth, "sign in again");
    const newKey = await add("vault-key-new", { auth: { kind: "key", key: KEY } });
    const newOauth = await add("oauth-new", { auth: { kind: "oauth" } });
    await listTools(newKey);
    await signIn(newOauth);
    await replaceInChat(open);
    await replaceInChat(newOauth);
    lasting.push(newKey, newOauth);
    for (const plug of lasting) await call(plug, "call after all that");
    // Speaks only MCP 2026-07-28. A build that can't isn't wrong, but going back to one loses the plug for now.
    const newest = await add("newest-protocol-only", { speaks: "2026" });
    plugs.pop();
    const headSpeaksIt = (await session.listPlug(newest.id)).ok;
    if (headSpeaksIt) await call(newest);

    if (!oneWay) {
      await new Promise((resolve) => setTimeout(resolve, DUE_MS));
      await swap("3. back to base", base);
      await firstCalls(lasting);
      await renewByClock(short);
      await renewAfterRefusal(oauth);
      await renewAfterRefusal(newOauth);
      if (headSpeaksIt)
        await check("newest-protocol-only: what going back does to it", async () => {
          const { problems } = await read(newest);
          return {
            problems: [],
            note: problems.length === 0 ? "still works" : `lost until head is back: ${problems[0]}`,
          };
        });
      for (const plug of lasting) await listTools(plug);
      await signIn(newOauth, "sign in again");
    }

    await new Promise((resolve) => setTimeout(resolve, DUE_MS));
    await swap(oneWay ? "3. head, restarted" : "4. head again", head);
    await firstCalls(headSpeaksIt ? [...lasting, newest] : lasting);
    await renewByClock(short);

    phase = "All along";
    await check("no key or token reached the model, the browser or this report", async () => {
      const secrets = [KEY, ...plugs.flatMap(({ server }) => server.tokens)];
      return {
        problems: [
          ...unless(heard.model.length > 0 && heard.browser.length > 0, "nothing was listened to"),
          ...leaksOf(secrets, {
            "the model": heard.model,
            "the browser": heard.browser,
            "the report": [JSON.stringify(steps)],
          }),
        ],
        note: `${secrets.length} secrets, ${heard.model.length + heard.browser.length} messages`,
      };
    });
    await check("no service objected, and nothing else was contacted", async () => ({
      problems: [
        ...new Set([
          ...session.servers.flatMap(({ seen }) => seen.flatMap(({ problem }) => problem ?? [])),
          ...session.strangers.map((request) => `unexpected request: ${request}`),
        ]),
      ],
    }));
  } catch (error) {
    // Without this phase's build there is nothing left to ask. What was found so far still counts.
    steps.push({ phase, step: "run to the end", problems: [(error as Error).message], note: "" });
  } finally {
    await session.close();
  }
  return steps;
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll(/\s+/g, " ");

export function renderUpgrade(
  names: { readonly base: string; readonly head: string; readonly oneWay: boolean },
  steps: readonly UpgradeStep[],
): string {
  const failed = steps.filter(({ problems }) => problems.length > 0);
  return [
    `**${failed.length === 0 ? "passed" : "FAILED"}**: ${steps.length - failed.length} of ${steps.length} steps. Base: ${names.base}. Head: ${names.head}. Mock services only.${names.oneWay ? " One-way: going back wasn't checked." : ""}`,
    "",
    "| Phase | Step | Result | Seen |",
    "| --- | --- | --- | --- |",
    ...steps.map(
      ({ phase, step, problems, note }) =>
        `| ${phase} | ${cell(step)} | ${problems.length === 0 ? "ok" : `**${cell(problems.join("; "))}**`} | ${cell(note)} |`,
    ),
    "",
  ].join("\n");
}
