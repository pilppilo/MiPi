// CI only, on Windows: node test/windows-install-smoke.mjs
// Runs the real one-liner (/v1/pair/install.ps1, the pinned pi-env and its scheduled task) against a local stand-in for
// MiPi's relay: a first install, a reinstall over the running agent, a recovery code for a revoked PC (the agent still
// running), and a failed install that must leave it running. After each, the task must run the agent with no window
// (MIPI-163), and stopping the task must stop the agent; at the end pi-env must be able to uninstall itself. It
// installs pi-env for the current user, so it refuses to run outside CI.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
/** What `install.ps1` is served with: a test can break the launcher in it. */
let served = (script) => script;
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  requests.push(`${request.method} ${request.url}`);
  const json = (status, value) =>
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  switch (request.url) {
    case "/v1/pair/install.ps1":
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(served(await installScript("windows", origin).text()));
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
    case "/v1/oauth/revoke":
      json(200, {});
      return;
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

const launcher = join(data, "launch.js");
/** Once the task is stopped, the launcher and its watcher end too, and the file they share is gone. */
async function launcherGone(step) {
  let left;
  for (let tries = 0; tries < 20; tries++) {
    const { code, output } = await powershell(
      `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter "Name = 'wscript.exe'" | Where-Object { $_.CommandLine -like '*launch.js*' } | ForEach-Object { $_.ProcessId }`,
    );
    assert.equal(code, 0, output);
    const files = readdirSync(data).filter((name) => /^launch\.js\..*\.tmp$/i.test(name));
    left = [...output.split(/\s+/).filter(Boolean), ...files];
    if (left.length === 0) return;
    await sleep(500);
  }
  assert.fail(`${step}: the launcher left ${left.join(", ")}`);
}
/** The agent runs through the launcher, with pi-env's own command, and none of its windows shows. */
async function runsHidden(step) {
  const task = enrollment().service.name;
  const { output } = await powershell(
    `$a = @((Get-ScheduledTask -TaskName '${task}').Actions)[0]; $a.Execute; $a.Arguments`,
  );
  const [execute, args] = output.trim().split(/\r?\n/);
  assert.match(execute, /\\System32\\wscript\.exe$/i, step);
  assert.equal(args.toLowerCase(), `//b //nologo "${launcher}"`.toLowerCase(), step);
  const text = readFileSync(launcher, "latin1");
  // oxlint-disable-next-line no-control-regex -- ASCII, control characters included.
  assert.match(text, /^[\x00-\x7f]*$/, `${step}: the launcher isn't plain ASCII`);
  const command = JSON.parse(/^var command = (".*");/.exec(text)[1]);
  assert.equal(command.toLowerCase(), `"${binary}" "agent"`.toLowerCase(), step);
  const shown = await powershell(
    `Add-Type 'using System;using System.Text;using System.Runtime.InteropServices;public class W{delegate bool P(IntPtr h,IntPtr l);[DllImport("user32.dll")]static extern bool EnumWindows(P p,IntPtr l);[DllImport("user32.dll")]static extern bool IsWindowVisible(IntPtr h);[DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetWindowText(IntPtr h,StringBuilder s,int n);public static string L(){var r="";EnumWindows((h,l)=>{var t=new StringBuilder(300);GetWindowText(h,t,300);if(IsWindowVisible(h)&&t.ToString().IndexOf("pi-env.exe",StringComparison.OrdinalIgnoreCase)>=0)r+=t+";";return true;},IntPtr.Zero);return r;}}'; [W]::L()`,
  );
  assert.equal(shown.code, 0, shown.output);
  assert.equal(shown.output.trim(), "", `${step}: pi-env shows a window`);
}

assert.ok(!existsSync(data), "pi-env is already installed here");
try {
  const first = await oneLiner();
  assert.equal(first.code, 0, first.output);
  const firstAgent = await runningAgent("first install");
  await runsHidden("first install");
  const id = enrollment().serverId;
  assert.equal(id, serverId);

  // Stopped with nothing but the task, and started again at once: one agent, a new one, with the same pairing.
  const task = enrollment().service.name;
  for (const stop of [
    `Stop-ScheduledTask -TaskName '${task}'`,
    `schtasks.exe /End /TN '${task}'`,
  ]) {
    const before = await runningAgent("before a stop");
    await powershell(stop);
    const deadline = Date.now() + 10_000;
    while ((await agents()).length > 0 && Date.now() < deadline) await sleep(200);
    assert.deepEqual(await agents(), [], "the agent outlived its task");
    await launcherGone("a stop");
    await powershell(`Start-ScheduledTask -TaskName '${task}'`);
    assert.notEqual(await runningAgent("after a stop"), before);
  }
  const bounced = await runningAgent("before a restart");
  await powershell(
    `Stop-ScheduledTask -TaskName '${task}'; Start-ScheduledTask -TaskName '${task}'`,
  );
  await sleep(5_000);
  assert.notEqual(await runningAgent("restart"), bounced);
  assert.equal(enrollment().serverId, id, "a restart changed the computer's id");

  requests.length = 0;
  const again = await oneLiner();
  assert.equal(again.code, 0, again.output);
  const secondAgent = await runningAgent("reinstall");
  await runsHidden("reinstall");
  assert.notEqual(secondAgent, firstAgent, "the reinstall kept the old process");
  assert.equal(enrollment().serverId, id, "the reinstall changed the computer's id");
  assert.ok(!requests.includes("POST /v1/oauth/device"), "the reinstall asked for a new code");

  const recovered = await oneLiner("ABCD-EFGH-JKMN-PQRS-TVWX");
  assert.equal(recovered.code, 0, recovered.output);
  // As MiPi reads it: PowerShell 5.1 can pipe a byte order mark before the code.
  assert.deepEqual(redeemed, { code: "ABCDEFGHJKMNPQRSTVWX", serverId: id });
  const thirdAgent = await runningAgent("recovery code");
  await runsHidden("recovery code");
  assert.notEqual(thirdAgent, secondAgent);
  assert.equal(enrollment().serverId, id, "the recovery code changed the computer's id");

  // The launcher can't be written: the install says so, and pi-env's own task keeps the PC online.
  rmSync(launcher);
  mkdirSync(launcher);
  const unhidden = await oneLiner();
  assert.notEqual(unhidden.code, 0, "the install should have said it couldn't hide pi-env");
  await runningAgent("couldn't hide");
  const { output: action } = await powershell(
    `@((Get-ScheduledTask -TaskName '${task}').Actions)[0].Execute`,
  );
  assert.equal(action.trim().toLowerCase(), binary.toLowerCase());
  rmSync(launcher, { recursive: true });

  // The launcher runs but never starts pi-env: its task is ended first, or Windows would ignore the start of pi-env's own.
  served = (script) => {
    const hangs = script.replace("shell.Run(command, 0, true)", "WScript.Sleep(600000)");
    assert.notEqual(hangs, script);
    return hangs;
  };
  const hung = await oneLiner();
  served = (script) => script;
  assert.notEqual(hung.code, 0, "the install should have said pi-env did not start");
  assert.match(hung.output, /pi-env did not start/);
  await runningAgent("the launcher hung");
  const { output: restoredAction } = await powershell(
    `@((Get-ScheduledTask -TaskName '${task}').Actions)[0].Execute`,
  );
  assert.equal(restoredAction.trim().toLowerCase(), binary.toLowerCase());

  const hidden = await oneLiner();
  assert.equal(hidden.code, 0, hidden.output);
  const hiddenAgent = await runningAgent("hidden again");
  await runsHidden("hidden again");

  // As pi-env 1.10.0 leaves it, with no version recorded: from 1.11.0 an install over the same version keeps the binary,
  // and this one must replace it. A folder where pi-env writes the new one makes that fail, after the old agent stopped.
  const { version: _recorded, ...older } = enrollment();
  writeFileSync(join(data, "agent.json"), JSON.stringify(older));
  mkdirSync(join(data, "bin", "pi-env.new"));
  const failed = await oneLiner();
  assert.notEqual(failed.code, 0, "the install should have failed");
  assert.match(failed.output, /pi-env install exited with code 1/);
  const restored = await runningAgent("failed install");
  await runsHidden("failed install");
  assert.notEqual(restored, hiddenAgent);
  assert.equal(enrollment().serverId, id);

  // Stopped first, and from a copy: pi-env 1.12.0 doesn't wait for its agent to exit, and Windows can't delete a program
  // that is running (MIPI-166), with pi-env's own task too.
  const copy = join(process.env.RUNNER_TEMP ?? process.env.TEMP, "pi-env-uninstall.exe");
  copyFileSync(binary, copy);
  rmSync(join(data, "bin", "pi-env.new"), { recursive: true, force: true });
  await powershell(`Stop-ScheduledTask -TaskName '${task}'`);
  for (let tries = 0; tries < 50 && (await agents()).length > 0; tries++) await sleep(200);
  await launcherGone("before the uninstall");
  const removed = await run(copy, ["uninstall"]);
  assert.equal(removed.code, 0, removed.output);
  assert.match(removed.output, /"stateRemoved":\s*true|"state_removed":\s*true/);
  assert.ok(!existsSync(data), "the uninstall left its folder");
  assert.deepEqual(await agents(), []);
  console.log(
    "Windows install, stop, reinstall, recovery code, failed reinstall and uninstall: passed",
  );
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
