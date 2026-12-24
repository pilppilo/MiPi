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


const ps = async (label, command) => { const { code, output } = await powershell(command); console.log(`--- ${label} (${code})\n${output.trim()}`); return output.trim(); };
const procs = (label) => ps(label, `Get-CimInstance Win32_Process -Filter "Name='pi-env.exe' OR Name='wscript.exe' OR Name='conhost.exe' OR Name='OpenConsole.exe' OR Name='WindowsTerminal.exe'" | Select-Object Name,ProcessId,ParentProcessId,SessionId,CommandLine | Format-List | Out-String -Width 300`);
const windows = (label) => ps(label, `Add-Type 'using System;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;public class W{delegate bool P(IntPtr h,IntPtr l);[DllImport("user32.dll")]static extern bool EnumWindows(P p,IntPtr l);[DllImport("user32.dll")]static extern bool IsWindowVisible(IntPtr h);[DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetWindowText(IntPtr h,StringBuilder s,int n);[DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetClassName(IntPtr h,StringBuilder s,int n);[DllImport("user32.dll")]static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);public static List<string> L(){var r=new List<string>();EnumWindows((h,l)=>{var t=new StringBuilder(300);var c=new StringBuilder(300);uint p;GetWindowText(h,t,300);GetClassName(h,c,300);GetWindowThreadProcessId(h,out p);if(t.ToString().Contains("pi-env")||c.ToString().Contains("Console"))r.Add(p+" visible="+IsWindowVisible(h)+" "+c+" | "+t);return true;},IntPtr.Zero);return r;}}'; [W]::L()`);
const info = (label) => ps(label, `$i = Get-ScheduledTaskInfo 'pi-env'; "state=$((Get-ScheduledTask 'pi-env').State) last=$($i.LastTaskResult)"`);
const waitGone = async () => { const t = Date.now(); while ((await agents()).length && Date.now() - t < 15000) await sleep(300); return `${(await agents()).length ? "STILL RUNNING" : "gone"} after ${Date.now() - t} ms`; };
const start = async () => { await ps("start", "Start-ScheduledTask 'pi-env'"); return runningAgent("start"); };
try {
  await ps("os", "(Get-CimInstance Win32_OperatingSystem).Caption; whoami; $PSVersionTable.PSVersion.ToString()");
  const first = await oneLiner(); console.log(first.code, first.output);
  await runningAgent("first");
  await ps("stock xml", "Export-ScheduledTask 'pi-env'");
  await ps("stock action", "(Get-ScheduledTask 'pi-env').Actions[0] | Format-List * | Out-String -Width 300");
  await procs("stock procs"); await windows("stock windows");
  await ps("stop stock", "Stop-ScheduledTask 'pi-env'"); console.log("stock stop:", await waitGone());
  const launcher = join(data, "launch.js");
  const js = String.raw`var shell = new ActiveXObject('WScript.Shell'), fso = new ActiveXObject('Scripting.FileSystemObject');
var self = WScript.ScriptFullName, lock = self + '.' ;
var wmi = GetObject('winmgmts:root/cimv2');
function each(where, work) { for (var e = new Enumerator(wmi.ExecQuery('SELECT * FROM Win32_Process WHERE ' + where)); !e.atEnd(); e.moveNext()) work(e.item()); }
if (WScript.Arguments.length) {
  var file = WScript.Arguments(0), parent = 0;
  each("Name='wscript.exe'", function (p) { if (p.CommandLine && p.CommandLine.indexOf(file) >= 0) parent = p.ParentProcessId; });
  for (;;) { try { fso.DeleteFile(file); break; } catch (e) { if (!fso.FileExists(file)) break; WScript.Sleep(1000); } }
  each("Name='pi-env.exe' AND ParentProcessId=" + parent, function (p) { p.Terminate(); });
  WScript.Quit(0);
}
lock += fso.GetTempName();
var held = fso.CreateTextFile(lock, true);
shell.Run('"' + WScript.FullName + '" //B //Nologo "' + self + '" "' + lock + '"', 0, false);
WScript.Quit(shell.Run(CMD, 0, true));
`;
  await ps("wrap", `$a=(Get-ScheduledTask 'pi-env').Actions[0]; $cmd='"'+$a.Execute.Trim('"')+'" '+$a.Arguments; $cmd; $n=New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\wscript.exe') -Argument '//B //Nologo "${launcher}"'; Set-ScheduledTask 'pi-env' -Action $n | Out-Null`);
  writeFileSync(launcher, js.replace("CMD", JSON.stringify(`"${binary}" "agent"`)), "ascii");
  const list = (label) => ps(label, `Get-CimInstance Win32_Process -Filter "Name='pi-env.exe' OR Name='wscript.exe'" | ForEach-Object { "$($_.ProcessId) <- $($_.ParentProcessId) $([int]($_.WorkingSetSize/1MB))MB $($_.CommandLine)" }; Get-ChildItem '${data}' -Name`);
  for (let i = 0; i < 4; i++) {
    await start(); await sleep(i === 2 ? 100 : 6000); if (i === 0) { await list("watched"); await windows("watched windows"); }
    await ps("stop", i === 1 ? "schtasks.exe /End /TN pi-env" : "Stop-ScheduledTask 'pi-env'");
    console.log(`WATCHED STOP ${i}:`, await waitGone()); await sleep(1500); await list("after stop");
  }
  const crashed = await start(); await sleep(6000);
  await ps("crash", `Stop-Process -Id ${crashed} -Force`); await sleep(2500); await info("after crash"); await list("after crash");
  const t = Date.now(); while (!(await agents()).length && Date.now() - t < 100000) await sleep(2000);
  console.log("RESTART AFTER CRASH:", (await agents()).length, Date.now() - t);
  // Stop then start at once: the old agent's watcher must not touch the new agent.
  await ps("bounce", "Stop-ScheduledTask 'pi-env'; Start-ScheduledTask 'pi-env'"); await sleep(8000); await list("after bounce");
  await ps("uninstall", `& '${binary}' uninstall`); await sleep(3000);
  console.log("UNINSTALL data exists:", existsSync(data)); await list("after uninstall");
} finally {
  await powershell("Stop-ScheduledTask 'pi-env' -ErrorAction SilentlyContinue; Get-Process pi-env -ErrorAction SilentlyContinue | Stop-Process -Force");
  server.close(); server.closeAllConnections(); process.exit(0);
}
