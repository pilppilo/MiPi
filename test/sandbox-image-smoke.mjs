// From the repo root with Docker running: node test/sandbox-image-smoke.mjs [--image <local image>]
// With --image it tests that ready image and leaves it in place (scripts/sandbox-image.ts pushes it next, MIPI-232).
// Exercise the image without inheriting HOME or other image variables on exec.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { image: { type: "string" } } });
const ready = values.image;
if (ready === "") throw new Error("--image needs the name of a local image");
const image = ready ?? "mipi-browser-test:" + randomUUID();
const containers = [];
const docker = (args, input) =>
  execFileSync("docker", args, { input, timeout: 60000, maxBuffer: 52 * 1024 * 1024 });
function profile(id, action, input) {
  return docker(
    [
      "exec",
      "-i",
      id,
      "env",
      "-i",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "/usr/local/bin/profile-sync.sh",
      action,
    ],
    input,
  );
}
function wait(id, url) {
  docker([
    "exec",
    id,
    "timeout",
    "30",
    "sh",
    "-ec",
    `until python3 -c 'import urllib.request; urllib.request.urlopen("${url}", timeout=1)' 2>/dev/null; do sleep 0.2; done`,
  ]);
}
// MIPI-118: Chromium opens its own tab soon after its DevTools port answers; MipiSandbox waits for that tab rather
// than opening one, which would land in a hidden window of its own.
function waitForPage(id) {
  docker([
    "exec",
    id,
    "timeout",
    "10",
    "sh",
    "-ec",
    `until python3 -c 'import json, urllib.request; t = json.load(urllib.request.urlopen("http://127.0.0.1:9222/json/list", timeout=1)); raise SystemExit(0 if any(x["type"] == "page" for x in t) else 1)' 2>/dev/null; do sleep 0.2; done`,
  ]);
}
// Share only the network namespace of the isolated image. Run the production driver in
// a Linux Node container even when the smoke test is launched from Windows.
function checkDesktop(id, verify = false) {
  const runner = docker([
    "create",
    "--network",
    "container:" + id,
    "node:22-bookworm-slim",
    "node",
    "--experimental-strip-types",
    "/tmp/desktop.mjs",
    ...(verify ? ["verify"] : []),
  ])
    .toString()
    .trim();
  try {
    for (const file of ["cdp.ts", "page-actions.ts"]) {
      docker([
        "cp",
        "src/extensions/optional/cloudflare-sandbox/" + file,
        runner + ":/tmp/" + file,
      ]);
    }
    docker(["cp", "test/sandbox-desktop-smoke.mjs", runner + ":/tmp/desktop.mjs"]);
    docker(["start", "-a", runner]);
    if (docker(["inspect", "--format", "{{.State.ExitCode}}", runner]).toString().trim() !== "0")
      throw new Error("The visible desktop check failed");
  } finally {
    docker(["rm", "-f", runner]);
  }
  if (verify) return;
  // The red owner window is on top. A missing title must fail, and the real
  // pre-fill guard must raise the green page without another CDP activation.
  const foreground = (title) =>
    docker(
      [
        "exec",
        "-i",
        id,
        "env",
        "-i",
        "PATH=/usr/local/bin:/usr/bin:/bin",
        "/usr/local/bin/foreground.sh",
      ],
      title,
    );
  try {
    foreground("missing-window");
    throw new Error("Missing sign-in window accepted");
  } catch (error) {
    if (error.status !== 14) throw error;
  }
  foreground("  swatch-228844\n ");
  checkDesktop(id, true);
}

function boot() {
  const id = docker(["run", "-d", "--network", "none", "-e", "WAIT_FOR_PROFILE=1", image])
    .toString()
    .trim();
  containers.push(id);
  wait(id, "http://127.0.0.1:6080/vnc.html");
  docker(["exec", id, "test", "!", "-f", "/tmp/mipi-chromium.pid"]);
  return id;
}
if (ready === undefined) {
  execFileSync(
    "docker",
    [
      "build",
      "--platform",
      "linux/amd64",
      "-t",
      image,
      "src/extensions/optional/cloudflare-sandbox/image",
    ],
    { stdio: "inherit" },
  );
}
try {
  // A stop before Chromium launched has nothing new to save: prepare exits 3 so the Worker keeps the backup quietly.
  const early = boot();
  try {
    profile(early, "prepare");
    throw new Error("prepare should exit 3 before Chromium launched");
  } catch (error) {
    if (error.status !== 3) throw error;
  }
  const first = boot();
  profile(first, "ready");
  wait(first, "http://127.0.0.1:9222/json/version");
  waitForPage(first);
  checkDesktop(first);
  docker(["exec", first, "touch", "/home/browser/profile/smoke-marker"]);
  profile(first, "prepare");
  const next = boot();
  profile(next, "restore", profile(first, "save"));
  profile(next, "install");
  wait(next, "http://127.0.0.1:9222/json/version");
  waitForPage(next);
  checkDesktop(next);
  docker(["exec", next, "test", "-f", "/home/browser/profile/smoke-marker"]);
} finally {
  if (containers.length) docker(["rm", "-f", ...containers]);
  if (ready === undefined) docker(["image", "rm", image]);
}
