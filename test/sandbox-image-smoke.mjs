// From the repo root with Docker running: node test/sandbox-image-smoke.mjs
// Exercise the image without inheriting HOME or other image variables on exec.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const image = "mipi-browser-test:" + randomUUID();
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
function boot() {
  const id = docker(["run", "-d", "--network", "none", "-e", "WAIT_FOR_PROFILE=1", image])
    .toString()
    .trim();
  containers.push(id);
  wait(id, "http://127.0.0.1:6080/vnc.html");
  docker(["exec", id, "test", "!", "-f", "/tmp/mipi-chromium.pid"]);
  return id;
}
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
  docker(["exec", first, "touch", "/home/browser/profile/smoke-marker"]);
  profile(first, "prepare");
  const next = boot();
  profile(next, "restore", profile(first, "save"));
  profile(next, "install");
  wait(next, "http://127.0.0.1:9222/json/version");
  waitForPage(next);
  docker(["exec", next, "test", "-f", "/home/browser/profile/smoke-marker"]);
} finally {
  if (containers.length) docker(["rm", "-f", ...containers]);
  docker(["image", "rm", image]);
}
