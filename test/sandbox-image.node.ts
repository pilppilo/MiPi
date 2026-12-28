/**
 * How the cloud browser's image is stored, reused and cleaned up (`scripts/sandbox-image.ts`, MIPI-232): over real
 * folders and a real built config's shape, with Docker, Wrangler and the registry played by the test.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";
import {
  type BuiltConfig,
  configImage,
  copiesToDelete,
  ensure,
  imageHash,
  imageTag,
  ownTags,
  prune,
  tagsOf,
  type Tools,
  withStoredImage,
} from "../scripts/sandbox-image.ts";

const REPO = "mipi-staging-mipisandbox-browser";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const SCRIPT = fileURLToPath(new URL("../scripts/sandbox-image.ts", import.meta.url));
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const time = (n: number) => `202612${String(n).padStart(2, "0")}000000`;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "mipi-sandbox-image-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A checkout after `pnpm build`: the redirect, the built config and the image's files. */
function checkout(t: TestContext, containers = true) {
  const root = folder(t);
  for (const dir of [".wrangler/deploy", "dist/mipi", "image"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(
    join(root, ".wrangler/deploy/config.json"),
    JSON.stringify({ configPath: "../../dist/mipi/wrangler.json", auxiliaryWorkers: [] }),
  );
  writeFileSync(join(root, "image/Dockerfile"), "FROM scratch\n");
  const config = join(root, "dist/mipi/wrangler.json");
  const image = { browser: { dockerfile: "../../image/Dockerfile" } };
  writeFileSync(
    config,
    JSON.stringify({
      name: "mipi-staging",
      vars: { MIPI_ENV: "staging" },
      ...(containers
        ? { containers: [{ name: "sandbox", class_name: "MipiSandbox", images: image }] }
        : {}),
    }),
  );
  const read = () => JSON.parse(readFileSync(config, "utf8")) as BuiltConfig;
  return { root, read, hash: imageHash(join(root, "image")) };
}

/** Cloudflare and Docker: `stored` maps each tag to its digest; `hang` names a command that never ends. */
function world(stored: Record<string, string | undefined>, hang?: string) {
  const commands: string[] = [];
  const logs: string[] = [];
  const minute = hang === undefined ? 60_000 : 20;
  const tools: Tools = {
    run: (command, args, { signal }) => {
      const line = [command === process.execPath ? "node" : command, ...args]
        .join(" ")
        .replace("pnpm exec wrangler containers ", "");
      commands.push(line);
      if (hang !== undefined && line.startsWith(hang)) {
        return new Promise((_, fail) =>
          signal.addEventListener("abort", () => fail(new Error("killed"))),
        );
      }
      if (line.startsWith("images list")) {
        const other = { name: `${REPO}-other`, tags: ["h-000000000000-20990101000000"] };
        return Promise.resolve(JSON.stringify([other, { name: REPO, tags: Object.keys(stored) }]));
      }
      if (line.startsWith("registries credentials")) {
        return Promise.resolve(JSON.stringify({ password: "pw" }));
      }
      if (line.startsWith("push ")) stored[line.split(":").at(-1)!] = digest(99);
      if (line.startsWith("images delete")) delete stored[line.split(/[: ]/)[3]!];
      return Promise.resolve("");
    },
    fetch: (url, init) => {
      const prefix = `https://registry.cloudflare.com/v2/${ACCOUNT}/${REPO}/manifests/`;
      assert.ok(url.startsWith(prefix), url);
      assert.equal(init.method, "HEAD");
      assert.equal(
        new Headers(init.headers).get("authorization"),
        `Basic ${Buffer.from("v1:pw").toString("base64")}`,
      );
      const found = stored[url.slice(prefix.length)];
      return Promise.resolve(
        found === undefined
          ? new Response(null, { status: 404 })
          : new Response(null, { headers: { "Docker-Content-Digest": found } }),
      );
    },
    now: () => new Date("2026-12-28T09:05:07.123Z"),
    log: (line) => logs.push(line),
    limits: { lookup: minute, build: minute, "smoke test": minute, push: minute, cleanup: minute },
  };
  const ran = (start: string) => commands.filter((line) => line.startsWith(start));
  return { tools, commands, logs, ran, stored };
}

const deployed = (config: BuiltConfig) => config.containers?.[0]?.images?.browser?.image;
const reference = (value: string) => `registry.cloudflare.com/${ACCOUNT}/${REPO}@${value}`;

test("the hash follows names and contents, not line endings or the order files were made in", (t) => {
  const make = (files: [string, string][]) => {
    const dir = folder(t);
    for (const [name, text] of files) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return imageHash(dir);
  };
  const base = make([
    ["Dockerfile", "a\nb\n"],
    ["sub/x.sh", "c\n"],
  ]);
  assert.match(base, /^[0-9a-f]{12}$/);
  assert.equal(
    make([
      ["sub/x.sh", "c\r\n"],
      ["Dockerfile", "a\r\nb\r\n"],
    ]),
    base,
  );
  for (const files of [
    [
      ["Dockerfile", "a\nB\n"],
      ["sub/x.sh", "c\n"],
    ],
    [
      ["Dockerfile", "a\nb\n"],
      ["sub/y.sh", "c\n"],
    ],
    [["Dockerfile", "a\nb\n"]],
  ] as [string, string][][]) {
    assert.notEqual(make(files), base);
  }
  assert.throws(() => make([]), /no files/);
  // Bytes that aren't valid UTF-8 still count, each one for itself.
  const binary = (byte: number) => {
    const dir = folder(t);
    writeFileSync(join(dir, "logo.png"), Buffer.from([byte]));
    return imageHash(dir);
  };
  assert.notEqual(binary(0xfe), binary(0xff));
});

test("tags carry the UTC time, sort newest first, and nobody else's are read", () => {
  const tag = imageTag("0123456789ab", new Date("2026-12-28T09:05:07.123Z"));
  assert.equal(tag, "h-0123456789ab-20261228090507");
  const older = "h-ffffffffffff-20261227235959";
  const newer = "h-000000000000-20270101000000";
  const foreign = [
    "wrangler-my4sgdlu",
    "latest",
    "h-0123456789ab",
    `${tag}-x`,
    "h-XYZ-20261228090507",
  ];
  assert.deepEqual(
    ownTags([older, ...foreign, newer, tag]).map((own) => own.tag),
    [newer, tag, older],
  );
});

test("the list is read for the one repository, and a shape it doesn't know is refused", () => {
  const listed = JSON.stringify([
    { name: REPO, tags: ["a", "b"] },
    { name: `${REPO}-2`, tags: ["c"] },
  ]);
  assert.deepEqual(tagsOf(listed, REPO), ["a", "b"]);
  assert.deepEqual(tagsOf("[]", REPO), []);
  assert.throws(() => tagsOf("{}", REPO), /unknown shape/);
  assert.throws(() => tagsOf(JSON.stringify([{ name: REPO }]), REPO), /unknown shape/);
});

test("five copies stay, the deployed one among them however old, and a shared digest is never deleted", () => {
  const copies = [9, 8, 7, 6, 5, 4, 3].map((n) => ({ tag: `t${n}`, digest: digest(n) }));
  const gone = (live: number, list = copies) =>
    copiesToDelete(list, digest(live)).map(({ tag }) => tag);
  assert.deepEqual(gone(9), ["t4", "t3"]);
  assert.deepEqual(gone(3), ["t5", "t4"]);
  assert.deepEqual(gone(9, copies.slice(0, 5)), []);
  // t0 is t9's image under an older tag, t1 is t8's: deleting either tag could delete the image that stays.
  const shared = [...copies, { tag: "t1", digest: digest(8) }, { tag: "t0", digest: digest(9) }];
  assert.ok(!gone(9, shared).includes("t1") && !gone(9, shared).includes("t0"));
  assert.throws(() => gone(1), /deleted none/);
});

test("the real staging config names this repository, production has no container", () => {
  const config = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
  const staging = configImage(unstable_readConfig({ config, env: "staging" }) as BuiltConfig);
  assert.equal(staging.kind, "dockerfile");
  assert.equal(staging.kind === "dockerfile" && staging.repository, REPO);
  assert.equal(configImage(unstable_readConfig({ config }) as BuiltConfig).kind, "none");
});

test("a config that Wrangler would build differently is refused", () => {
  const config = (images: Record<string, Record<string, unknown>>): BuiltConfig => ({
    name: "mipi-staging",
    containers: [{ class_name: "MipiSandbox", images }],
  });
  const dockerfile = "Dockerfile";
  assert.throws(() => configImage(config({})), /found 0/);
  assert.throws(() => configImage(config({ a: { dockerfile }, b: { dockerfile } })), /found 2/);
  assert.throws(() => configImage(config({ a: { dockerfile, build_vars: {} } })), /build_vars/);
  assert.throws(() => configImage(config({ a: { image: "x:latest" } })), /no digest/);
  const stored = withStoredImage(config({ browser: { dockerfile } }), reference(digest(1)));
  assert.deepEqual(configImage(stored), { kind: "stored", repository: REPO, digest: digest(1) });
});

test("unchanged files deploy the newest stored copy by its digest, with no build and no upload", async (t) => {
  const { root, read, hash } = checkout(t);
  const { tools, ran } = world({
    [`h-${hash}-${time(1)}`]: digest(1),
    [`h-${hash}-${time(3)}`]: digest(3),
    [`h-aaaaaaaaaaaa-${time(9)}`]: digest(9),
    "wrangler-my4sgdlu": digest(8),
  });
  await ensure(tools, { root, account: ACCOUNT, rebuild: false });
  assert.equal(deployed(read()), reference(digest(3)));
  assert.equal((read() as { vars?: unknown }).vars !== undefined, true);
  assert.deepEqual([...ran("docker"), ...ran("push"), ...ran("node")], []);
});

test("changed files are built and pushed once", async (t) => {
  const { root, read, hash } = checkout(t);
  const { tools, ran } = world({ [`h-aaaaaaaaaaaa-${time(9)}`]: digest(9) });
  await ensure(tools, { root, account: ACCOUNT, rebuild: false });
  assert.equal(ran("docker build").length, 1);
  assert.ok(!ran("docker build")[0]!.includes("--no-cache"));
  // The Dockerfile the config names, whatever it is called.
  assert.ok(ran("docker build")[0]!.includes(` -f ${join(root, "image/Dockerfile")} `));
  assert.deepEqual(ran("push"), [`push ${REPO}:h-${hash}-20261228090507`]);
  assert.equal(deployed(read()), reference(digest(99)));
});

test("a tag whose image is gone is passed over", async (t) => {
  const { root, read, hash } = checkout(t);
  const { tools, ran } = world({
    [`h-${hash}-${time(3)}`]: undefined,
    [`h-${hash}-${time(1)}`]: digest(1),
  });
  await ensure(tools, { root, account: ACCOUNT, rebuild: false });
  assert.equal(deployed(read()), reference(digest(1)));
  assert.deepEqual(ran("push"), []);
});

test("a password Wrangler prints in an unknown shape never reaches the error", async (t) => {
  for (const printed of ["hunter2-secret", '{"token":"hunter2-secret"}', "null"]) {
    const { root, hash } = checkout(t);
    const { tools } = world({ [`h-${hash}-${time(1)}`]: digest(1) });
    const run: Tools["run"] = (command, args, options) =>
      args.includes("credentials") ? Promise.resolve(printed) : tools.run(command, args, options);
    await assert.rejects(
      ensure({ ...tools, run }, { root, account: ACCOUNT, rebuild: false }),
      /^Error: Browser image lookup: Wrangler printed no registry password$/,
    );
  }
});

test("a rebuild ignores the stored copy, and tests the image it is about to push", async (t) => {
  const { root, read, hash } = checkout(t);
  const { tools, commands } = world({ [`h-${hash}-${time(3)}`]: digest(3) });
  await ensure(tools, { root, account: ACCOUNT, rebuild: true });
  const image = `${REPO}:h-${hash}-20261228090507`;
  const [build, smoke, push] = commands;
  assert.match(build!, /^docker build .*--no-cache --pull /);
  assert.ok(build!.includes(` -t ${image} `));
  assert.ok(smoke!.startsWith("node ") && smoke!.endsWith(`--image ${image}`));
  assert.equal(push, `push ${image}`);
  assert.equal(deployed(read()), reference(digest(99)));
});

test("a build with no container does nothing, asked to rebuild or not", async (t) => {
  const { root, read } = checkout(t, false);
  const before = read();
  const { tools, commands } = world({});
  await ensure(tools, { root, account: ACCOUNT, rebuild: true });
  await ensure(tools, { root, account: ACCOUNT, rebuild: false });
  await prune(tools, { root, account: ACCOUNT });
  assert.deepEqual(commands, []);
  assert.deepEqual(read(), before);
});

test("each step that hangs is stopped by its own limit, says which it was, and leaves the config alone", async (t) => {
  for (const [hang, step, rebuild] of [
    ["images list", "lookup", false],
    ["docker build", "build", false],
    ["node", "smoke test", true],
    ["push", "push", false],
  ] as const) {
    const { root, read } = checkout(t);
    const before = read();
    const { tools } = world({}, hang);
    await assert.rejects(
      ensure(tools, { root, account: ACCOUNT, rebuild }),
      new RegExp(`^Error: Browser image ${step}: stopped after its limit`),
    );
    assert.deepEqual(read(), before);
  }
});

test("the cleanup after a deploy deletes only old copies of its own", async (t) => {
  const { root, hash } = checkout(t);
  const stored: Record<string, string> = { "wrangler-my4sgdlu": digest(50) };
  for (const n of [2, 3, 4, 5, 6, 7]) stored[`h-aaaaaaaaaaaa-${time(n)}`] = digest(n);
  // The deployed copy is the oldest, as after a rollback to an old image.
  stored[`h-${hash}-${time(1)}`] = digest(1);
  const { tools, ran } = world(stored);
  await assert.rejects(prune(tools, { root, account: ACCOUNT }), /deleted none/);
  await ensure(tools, { root, account: ACCOUNT, rebuild: false });
  await prune(tools, { root, account: ACCOUNT });
  assert.deepEqual(ran("images delete"), [
    `images delete ${REPO}:h-aaaaaaaaaaaa-${time(3)} --skip-confirmation`,
    `images delete ${REPO}:h-aaaaaaaaaaaa-${time(2)} --skip-confirmation`,
  ]);
  assert.ok("wrangler-my4sgdlu" in stored);
});

test("copied out of the repo, as rollback.yml does, it still runs in another checkout", (t) => {
  const { root } = checkout(t, false);
  const copy = join(folder(t), "sandbox-image.ts");
  copyFileSync(SCRIPT, copy);
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT };
  const printed = execFileSync(process.execPath, [copy, "ensure"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.match(printed, /no container/);
});
