// CI only, on Windows: node test/windows-install-smoke.mjs
// Runs the real one-liner (/v1/pair/install.ps1, the pinned pi-env and its scheduled task) against a local stand-in for
// MiPi's relay: a first install, a reinstall over the running agent, a recovery code for a revoked PC (the agent still
// running), and a failed install that must leave it running. It
// installs pi-env for the current user, so it refuses to run outside CI.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { installScript } from "../src/extensions/optional/computers/install.ts";
import { normalizeCode } from "../src/extensions/optional/computers/tokens.ts";
import { installCommands } from "../src/lib/computer-install.ts";

if (process.platform !== "win32" || !process.env.CI) {
  throw new Error("This installs pi-env for the current user: it runs only in CI, on Windows.");
}

const requests = [];
let serverId;
let redeemed;
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  requests.push(`${request.method} ${request.url}`);
  const json = (status, value) =>
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  switch (request.url) {
    case "/v1/pair/install.ps1":
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(await installScript("windows", origin).text());
      return;
    case "/v1/oauth/device":
      serverId = new URLSearchParams(body).get("server_id");
      json(200, {
        device_code: "device",
        user_code: "ABCD2345",
        verification_uri: `${origin}/`,
        expires_in: 60,
        interval: 1,
      });
      return;
    case "/v1/oauth/token": {
      const form = new URLSearchParams(body);
      if (form.get("grant_type")?.endsWith("enrollment_code")) {
        redeemed = { code: normalizeCode(form.get("code")), serverId: form.get("server_id") };
      }
      json(200, {
        access_token: "access",
        refresh_token: "refresh",
        expires_in: 3600,
        server_id: serverId,
        organization_id: "owner",
        principal_id: "owner",
      });
      return;
    }
    default:
      // The relay's own answer while Computers is off: pi-env stays up and retries.
      json(409, { error: "Computers is turned off" });
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// The runner's PowerShell 7 hands down its own module path, with which 5.1 can't load its modules.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
);

/** Runs a program without blocking the stand-in server; its exit code and output. */
function run(program, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 180_000,
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    // `exit`, not `close`: the agent the installer starts may hold the pipes open.
    child.on("exit", (code) => resolve({ code, output }));
  });
}
// Windows PowerShell 5.1, which every Windows has.
const powershell = (command) =>
  run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command]);
const oneLiner = (code) => powershell(installCommands(origin, code).windows);

const data = join(process.env.LOCALAPPDATA, "Pi", "Env");
const binary = join(data, "bin", "pi-env.exe");
const enrollment = () => JSON.parse(readFileSync(join(data, "agent.json"), "utf8"));
const agents = async () => {
  const { output } = await powershell(
    `Get-Process pi-env -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${binary}' } | ForEach-Object { $_.Id }`,
  );
  return output.split(/\s+/).filter(Boolean);
};
async function runningAgent(step) {
  for (let tries = 0; tries < 20; tries++) {
    const found = await agents();
    if (found.length === 1) return found[0];
    await sleep(500);
  }
  throw new Error(`${step}: the agent isn't running`);
}

assert.ok(!existsSync(data), "pi-env is already installed here");
try {
  const first = await oneLiner();
  assert.equal(first.code, 0, first.output);
  const firstAgent = await runningAgent("first install");
  const id = enrollment().serverId;
  assert.equal(id, serverId);

  requests.length = 0;
  const again = await oneLiner();
  assert.equal(again.code, 0, again.output);
  const secondAgent = await runningAgent("reinstall");
  assert.notEqual(secondAgent, firstAgent, "the reinstall kept the old process");
  assert.equal(enrollment().serverId, id, "the reinstall changed the computer's id");
  assert.ok(!requests.includes("POST /v1/oauth/device"), "the reinstall asked for a new code");

  const recovered = await oneLiner("ABCD-EFGH-JKMN-PQRS-TVWX");
  assert.equal(recovered.code, 0, recovered.output);
  // As MiPi reads it: PowerShell 5.1 can pipe a byte order mark before the code.
  assert.deepEqual(redeemed, { code: "ABCDEFGHJKMNPQRSTVWX", serverId: id });
  const thirdAgent = await runningAgent("recovery code");
  assert.notEqual(thirdAgent, secondAgent);
  assert.equal(enrollment().serverId, id, "the recovery code changed the computer's id");

  // As pi-env 1.10.0 leaves it, with no version recorded: from 1.11.0 an install over the same version keeps the binary,
  // and this one must replace it. A folder where pi-env writes the new one makes that fail, after the old agent stopped.
  const { version: _recorded, ...older } = enrollment();
  writeFileSync(join(data, "agent.json"), JSON.stringify(older));
  mkdirSync(join(data, "bin", "pi-env.new"));
  const failed = await oneLiner();
  assert.notEqual(failed.code, 0, "the install should have failed");
  assert.match(failed.output, /pi-env install exited with code 1/);
  const restored = await runningAgent("failed install");
  assert.notEqual(restored, thirdAgent);
  assert.equal(enrollment().serverId, id);
  console.log("Windows install, reinstall, recovery code and failed reinstall: passed");
} finally {
  if (existsSync(binary)) {
    await powershell("Stop-ScheduledTask -TaskName 'pi-env' -ErrorAction SilentlyContinue");
    await powershell(
      "Unregister-ScheduledTask -TaskName 'pi-env' -Confirm:$false -ErrorAction SilentlyContinue",
    );
    await powershell("Get-Process pi-env -ErrorAction SilentlyContinue | Stop-Process -Force");
    rmSync(data, { recursive: true, force: true, maxRetries: 10 });
  }
  server.close();
  server.closeAllConnections();
}
