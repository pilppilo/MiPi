/** The preview script (MIPI-261) against a stand-in for Wrangler: whom it deploys to and deletes, and when keys go. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main, NAME, type World } from "../scripts/preview-worker.ts";

const MIPI = "a".repeat(32);
const OTHER = "b".repeat(32);
/** What a plain build of MiPi says, as far as the script reads it. */
const BUILT = {
  name: "mipi",
  main: "index.js",
  vars: { MIPI_ENV: "production" },
  durable_objects: { bindings: [{ name: "AGENT", class_name: "MipiAgent" }] },
  exports: { MipiAgent: { type: "durable-object", storage: "sqlite" } },
};

function setup(options: { typed?: string | undefined; wranglerDeletes?: boolean } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "preview-test-"));
  mkdirSync(join(folder, "dist", "mipi"), { recursive: true });
  writeFileSync(join(folder, "dist", "mipi", "wrangler.json"), JSON.stringify(BUILT));
  /** account → Worker → the tags of its versions, oldest first. The last one is deployed, unless `state.live` says. */
  const cloud: Record<string, Record<string, string[]>> = {
    [MIPI]: { "mipi-staging": ["0.2.0"], mipi: ["0.2.0"] },
    [OTHER]: {},
  };
  const shown: { args: readonly string[]; account: string | undefined }[] = [];
  const said: string[] = [];
  const state = {
    typed: "typed" in options ? options.typed : NAME,
    wranglerDeletes: options.wranglerDeletes ?? true,
    broken: false,
    /** The preview's deployed versions, by their place in the list. */
    live: undefined as readonly number[] | undefined,
  };
  const world: World = {
    show: (args, account) => {
      shown.push({ args, account });
      if (args[0] === "deploy")
        (cloud[account!]![NAME] ??= []).push(args[args.indexOf("--tag") + 1]!);
      if (args[0] === "delete" && state.wranglerDeletes) delete cloud[account!]![args[1]!];
      // As the real one does, whether it deleted or was told no.
      return 0;
    },
    read: (args, account) => {
      if (args[0] === "whoami")
        return {
          status: 0,
          out: JSON.stringify({
            email: "o@example.com",
            accounts: [
              { id: MIPI, name: "MiPi" },
              { id: OTHER, name: "Other" },
            ],
          }),
          err: "",
        };
      const name = args[args.indexOf("--name") + 1]!;
      if (state.broken && name === NAME) return { status: 1, out: "", err: "fetch failed" };
      const tags = cloud[account!]?.[name];
      const answer = (value: unknown) => ({ status: 0, out: JSON.stringify(value), err: "" });
      if (tags === undefined)
        return {
          status: 1,
          out: "",
          err: "This Worker does not exist on your account. [code: 10007]",
        };
      const [group, command, id] = args;
      if (group === "deployments" && command === "status") {
        const live = (name === NAME ? state.live : undefined) ?? [tags.length - 1];
        return answer({
          created_on: "2026-12-31",
          versions: live.map((i) => ({ version_id: `v${i}`, percentage: 100 / live.length })),
        });
      }
      if (group === "versions" && command === "view") {
        const tag = tags[Number(id!.slice(1))];
        return answer({ id, annotations: tag === "" ? {} : { "workers/tag": tag } });
      }
      throw new Error(`The stand-in doesn't know: ${args.join(" ")}`);
    },
    ask: async () => state.typed,
    say: (line) => said.push(line),
    keysFile: join(folder, "keys.json"),
    modelKey: "model-key",
  };
  const up = (account = MIPI) => main(["up", "--account", account, "--checkout", folder], world);
  const down = (account = MIPI) => main(["down", "--account", account], world);
  return {
    world,
    cloud,
    shown,
    said,
    state,
    up,
    down,
    folder,
    keys: () => existsSync(world.keysFile),
  };
}

test("declining here deletes nothing and keeps the keys", async () => {
  const s = setup();
  await s.up();
  const before = readFileSync(s.world.keysFile, "utf8");
  for (const typed of ["no", "", "mipi", undefined]) {
    s.state.typed = typed;
    assert.equal(await s.down(), 1);
  }
  assert.equal(readFileSync(s.world.keysFile, "utf8"), before);
  assert.ok(s.cloud[MIPI]![NAME]);
  assert.ok(!s.shown.some(({ args }) => args[0] === "delete"));
});

test("declining Wrangler's own question keeps the keys, though it exits with 0", async () => {
  const s = setup({ wranglerDeletes: false });
  await s.up();
  assert.equal(await s.down(), 1);
  assert.ok(s.keys());
  assert.match(s.said.at(-1)!, /still there\. The keys stay/);
});

test("an unclear answer after deleting keeps the keys, and a second run finishes", async () => {
  const s = setup();
  await s.up();
  const show = s.world.show;
  const flaky: World = {
    ...s.world,
    show: (args, account) => {
      s.state.broken = true;
      return show(args, account);
    },
  };
  assert.equal(await main(["down", "--account", MIPI], flaky), 1);
  assert.ok(s.keys());
  s.state.broken = false;
  assert.equal(await s.down(), 0);
  assert.ok(!s.keys());
});

test("a deletion that worked removes that Worker, its keys and nothing else", async () => {
  const s = setup();
  await s.up();
  assert.equal(await s.down(), 0);
  assert.ok(!s.keys());
  assert.deepEqual(Object.keys(s.cloud[MIPI]!), ["mipi-staging", "mipi"]);
  assert.deepEqual(s.shown.at(-1), { args: ["delete", NAME], account: MIPI });
});

test("deploys only after the name is typed, and says to whom first", async () => {
  const s = setup({ typed: "yes" });
  assert.equal(await s.up(), 1);
  assert.equal(s.shown.length, 0);
  assert.ok(!s.keys());
  assert.ok(
    s.said.some((line) => line.includes(`MiPi (${MIPI})`)) &&
      s.said.some((line) => line.includes(NAME)),
  );
});

test("a second deploy keeps the first one's keys, and every one is named, tagged and in the account", async () => {
  const s = setup();
  await s.up();
  const before = readFileSync(s.world.keysFile, "utf8");
  await s.up();
  assert.equal(readFileSync(s.world.keysFile, "utf8"), before);
  for (const { args, account } of s.shown) {
    assert.equal(account, MIPI);
    assert.equal(args[args.indexOf("--name") + 1], NAME);
  }
  const config = JSON.parse(
    readFileSync(join(s.folder, "dist", "mipi", "wrangler.preview-296.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(config["name"], NAME);
  assert.equal(config["account_id"], MIPI);
});

test("refuses another account, one the login can't reach, and keys of another account", async () => {
  const s = setup();
  await assert.rejects(s.up(OTHER), /doesn't look like MiPi's account/);
  await assert.rejects(s.up("c".repeat(32)), /can't reach account/);
  await assert.rejects(main(["down"], s.world), /Pass --account/);
  await s.up();
  s.cloud[OTHER]!["mipi-staging"] = ["x"];
  await assert.rejects(s.down(OTHER), /belong to account/);
  assert.ok(s.keys());
});

test("refuses a Worker of that name it didn't make, and one it can't look up", async () => {
  const s = setup();
  s.cloud[MIPI]![NAME] = ["someone-else"];
  await assert.rejects(s.up(), /no keys for it here/);
  await assert.rejects(s.down(), /no keys for it here/);
  delete s.cloud[MIPI]![NAME];
  await s.up();
  s.cloud[MIPI]![NAME] = ["someone-else"];
  await assert.rejects(s.down(), /isn't what this script deployed/);
  s.state.broken = true;
  await assert.rejects(s.down(), /Can't tell whether/);
  assert.ok(s.keys());
  assert.equal(s.shown.length, 1);
});

test("goes by what is deployed now: an own version further back proves nothing", async () => {
  const s = setup();
  await s.up();
  // Deployed over it since, with a tag of its own or none.
  for (const tag of ["someone-else", ""]) {
    s.cloud[MIPI]![NAME]!.push(tag);
    await assert.rejects(s.up(), /deployed there now isn't what this script deployed/);
    await assert.rejects(s.down(), /deployed there now isn't what this script deployed/);
  }
  assert.ok(s.keys());
  assert.equal(s.shown.length, 1);
  // The other way around: an own version is deployed again, and a stranger's is only uploaded.
  s.state.live = [0];
  assert.equal(await s.down(), 0);
});

test("a gradual rollout is its own only when every version that serves is", async () => {
  const s = setup();
  await s.up();
  await s.up();
  s.cloud[MIPI]![NAME]!.push("someone-else");
  s.state.live = [1, 2];
  await assert.rejects(s.down(), /isn't what this script deployed/);
  s.state.live = [0, 1];
  assert.equal(await s.down(), 0);
});

test("a deploy by someone else while the question waits stops both", async () => {
  const s = setup();
  await s.up();
  const meddled: World = {
    ...s.world,
    ask: async () => {
      s.cloud[MIPI]![NAME]!.push("someone-else");
      return NAME;
    },
  };
  for (const args of [
    ["down", "--account", MIPI],
    ["up", "--account", MIPI, "--checkout", s.folder],
  ]) {
    assert.equal(await main(args, meddled), 1);
    s.cloud[MIPI]![NAME]!.pop();
  }
  assert.ok(s.keys());
  assert.equal(s.shown.length, 1);
});

test("a deployed version that can't be read is never taken for its own", async () => {
  const s = setup();
  await s.up();
  const blind: World = {
    ...s.world,
    read: (args, account) =>
      args[1] === "view" && args.includes(NAME)
        ? { status: 1, out: "", err: "fetch failed" }
        : s.world.read(args, account),
  };
  await assert.rejects(main(["down", "--account", MIPI], blind), /Can't tell whether/);
  assert.ok(s.keys());
});

test("refuses Durable Objects of another Worker before anything is asked or deployed", async () => {
  const own = BUILT.durable_objects.bindings[0]!;
  const bound = (binding: object) => ({ durable_objects: { bindings: [own, binding] } });
  const cases: readonly (readonly [string, object])[] = [
    ["production's", bound({ name: "B", class_name: "MipiAgent", script_name: "mipi" })],
    ["staging's", bound({ name: "B", class_name: "MipiAgent", script_name: "mipi-staging" })],
    ["its own by name", bound({ name: "B", class_name: "MipiAgent", script_name: NAME })],
    ["an environment's", bound({ name: "B", class_name: "MipiAgent", environment: "staging" })],
    ["a class it doesn't export", bound({ name: "B", class_name: "Elsewhere" })],
    ["a name every object has", bound({ name: "B", class_name: "toString" })],
    [
      "one it would take over",
      {
        exports: {
          MipiAgent: {
            type: "durable-object",
            storage: "sqlite",
            state: "expecting-transfer",
            transfer_from: "mipi",
          },
        },
      },
    ],
  ];
  for (const [name, change] of cases) {
    const s = setup();
    writeFileSync(
      join(s.folder, "dist", "mipi", "wrangler.json"),
      JSON.stringify({ ...BUILT, ...change }),
    );
    let asked = false;
    const world: World = {
      ...s.world,
      ask: async () => {
        asked = true;
        return NAME;
      },
    };
    for (const how of [["--account", MIPI], ["--dry-run"]])
      await assert.rejects(
        main(["up", "--checkout", s.folder, ...how], world),
        /only use Durable Objects of its own/,
        name,
      );
    assert.deepEqual([asked, s.shown.length, s.keys()], [false, 0, false], name);
    assert.ok(!existsSync(join(s.folder, "dist", "mipi", "wrangler.preview-296.json")), name);
  }
});

test("what Wrangler is handed binds only the copy's own objects", async () => {
  const s = setup();
  await s.up();
  const config = JSON.parse(
    readFileSync(join(s.folder, "dist", "mipi", "wrangler.preview-296.json"), "utf8"),
  ) as typeof BUILT;
  assert.deepEqual(config.durable_objects, BUILT.durable_objects);
  assert.deepEqual(config.exports, BUILT.exports);
});
