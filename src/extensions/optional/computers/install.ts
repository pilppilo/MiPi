/** pi-ledger L25: official npm archive and its published SHA-512 integrity, pinned together. */
export const PI_ENV_VERSION = "1.11.0";
const PI_ENV_INTEGRITY =
  "ti0A3TBF1Ihuay76Lz1RXu9r0Cx/D+hXUlM39VQg7Jq/TXbjQo7mf/PrVIcsKtqTGBBcGhMg0I2q3L+rUpofRw==";
const archiveUrl = `https://registry.npmjs.org/@earendil-works/pi-env/-/pi-env-${PI_ENV_VERSION}.tgz`;
const sha512 = Array.from(atob(PI_ENV_INTEGRITY), (byte) =>
  byte.charCodeAt(0).toString(16).padStart(2, "0"),
).join("");

export function installScript(os: "linux" | "windows", origin: string): Response {
  return new Response(os === "linux" ? linux(origin) : windows(origin), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Both scripts take an optional pairing code (a revoked PC's recovery code) from a variable, `MIPI_CODE` or `$MipiCode`
 * (`src/lib/computer-install.ts`), clear it, and hand it to pi-env on stdin: never in a process's arguments.
 */
function linux(origin: string): string {
  return String.raw`#!/bin/sh
set -eu
code=${"${MIPI_CODE:-}"}
unset MIPI_CODE
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) arch=x64 ;;
  Linux:aarch64|Linux:arm64) arch=arm64 ;;
  *) echo "pi-env needs Linux on x64 or arm64." >&2; exit 1 ;;
esac
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
curl -fsSL --proto '=https' --proto-redir '=https' '${archiveUrl}' -o "$work/pi-env.tgz"
if ! printf '%s  %s\n' '${sha512}' "$work/pi-env.tgz" | sha512sum -c - >/dev/null; then
  echo 'The pi-env archive failed its SHA-512 integrity check.' >&2
  exit 1
fi
binary="package/bin/pi-env-linux-$arch/pi-env"
tar -xzf "$work/pi-env.tgz" -C "$work" "$binary"
gateway='${origin.replaceAll("'", "'\\''")}'
if [ -n "$code" ]; then
  printf '%s' "$code" | "$work/$binary" install --gateway "$gateway" --code-stdin
else
  "$work/$binary" install --gateway "$gateway"
fi
`;
}

/**
 * pi-ledger L25: what the Windows task runs instead of `pi-env.exe`, whose task opens a console window that ends the
 * agent when it is closed. `wscript.exe` has no window and starts the agent hidden. Ending a task ends only the process it
 * started, so this one starts itself a second time, to watch: the first holds a file open for as long as it lives, and
 * once the second can delete that file, it ends the agent the first one left. JScript, since Windows is dropping VBScript.
 * The installer puts `var command = "…";` before it, all in ASCII.
 */
const WINDOWS_LAUNCHER = `var shell = new ActiveXObject("WScript.Shell");
var files = new ActiveXObject("Scripting.FileSystemObject");
var self = WScript.ScriptFullName;
function each(where, work) {
  var found = GetObject("winmgmts:root/cimv2").ExecQuery("SELECT * FROM Win32_Process WHERE " + where);
  for (var all = new Enumerator(found); !all.atEnd(); all.moveNext()) work(all.item());
}
if (WScript.Arguments.length > 0) {
  var watched = WScript.Arguments(0);
  var starter = 0;
  each("Name = 'wscript.exe'", function (one) {
    if (one.CommandLine && one.CommandLine.indexOf(watched) >= 0) starter = one.ParentProcessId;
  });
  while (files.FileExists(watched)) {
    try { files.DeleteFile(watched); } catch (held) { WScript.Sleep(500); }
  }
  if (starter > 0) {
    each("Name = 'pi-env.exe' AND ParentProcessId = " + starter, function (one) { one.Terminate(); });
  }
  WScript.Quit(0);
}
try { files.DeleteFile(self + ".*.tmp"); } catch (none) {}
var held = self + "." + files.GetTempName();
var open = files.CreateTextFile(held, true);
shell.Run('"' + WScript.FullName + '" //B //Nologo "' + self + '" "' + held + '"', 0, false);
WScript.Quit(shell.Run(command, 0, true));
`;

/**
 * pi-ledger L25: on Windows pi-env 1.11.0 ends the old agent's task but never waits for it to exit, so replacing its
 * running `pi-env.exe` fails (os error 5), and then it leaves the task stopped. So the script stops the installed agent
 * and waits first, and starts its task again if anything after that fails or is cancelled. It uses the ScheduledTasks
 * cmdlets because Windows PowerShell 5.1 turns `schtasks`' stderr into an error under `Stop`.
 *
 * pi-env's task then opens a console window, so its action is changed to run `WINDOWS_LAUNCHER` (`launch.js`, in pi-env's
 * data folder) with the command pi-env gave it. Everything else about the task stays pi-env's. If that fails, the task
 * is put back as it was: a window is better than a PC that is offline.
 */
function windows(origin: string): string {
  return `$ErrorActionPreference = 'Stop'
$code = Get-Variable -Name MipiCode -ValueOnly -ErrorAction SilentlyContinue
$MipiCode = $null
$processor = $env:PROCESSOR_ARCHITEW6432
if (!$processor) { $processor = $env:PROCESSOR_ARCHITECTURE }
$arch = switch ($processor) {
  'AMD64' { 'x64' }
  'ARM64' { 'arm64' }
  default { throw 'pi-env needs Windows on x64 or arm64.' }
}
$work = Join-Path ([IO.Path]::GetTempPath()) ('mipi-pi-env-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$oldTask = $null
$installed = $false
function Get-Agent { Get-Process -Name 'pi-env' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $oldBinary } }
function Test-Running($task) { $task -and (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue).State -eq 'Running' }
function Stop-Agent($task) {
  if ($task) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue }
  $deadline = (Get-Date).AddSeconds(10)
  while ((Test-Running $task) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
  while (@(Get-Agent).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
  Get-Agent | Stop-Process -Force -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds(5)
  while (@(Get-Agent).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
  if (@(Get-Agent).Count) { throw 'The installed pi-env did not stop.' }
}
function Start-Agent($task) {
  if (!@(Get-Agent).Count) { Start-ScheduledTask -TaskName $task }
  $deadline = (Get-Date).AddSeconds(10)
  while (!@(Get-Agent).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
  if (!@(Get-Agent).Count) { throw 'pi-env did not start.' }
}
function Get-AgentTask {
  if (!(Test-Path -LiteralPath $enrollment)) { return }
  $service = (Get-Content -LiteralPath $enrollment -Raw -Encoding UTF8 | ConvertFrom-Json).service
  if ($service -and $service.kind -eq 'schtasks') { $service.name }
}
function Hide-Agent($task) {
  $launcher = Join-Path $data 'launch.js'
  $arguments = '//B //Nologo "' + $launcher + '"'
  $stock = @((Get-ScheduledTask -TaskName $task).Actions)[0]
  if ($stock.Execute -like '*\\wscript.exe' -and $stock.Arguments -eq $arguments -and (Test-Path -LiteralPath $launcher -PathType Leaf)) {
    Start-Agent $task
    return
  }
  $program = $stock.Execute.Trim('"')
  if ($program.StartsWith('\\\\?\\')) { $program = $program.Substring(4) }
  if ([IO.Path]::GetFullPath($program) -ne [IO.Path]::GetFullPath($oldBinary)) {
    throw "The scheduled task $task does not run pi-env."
  }
  $command = ('"' + $program + '" ' + $stock.Arguments).Trim()
  $literal = -join ($command.ToCharArray() | ForEach-Object {
    if ($_ -cmatch '[A-Za-z0-9 .:_-]') { $_ } else { '\\u{0:x4}' -f [int]$_ }
  })
  $js = 'var command = "' + $literal + '";' + [char]10 + @'
${WINDOWS_LAUNCHER}'@
  $hidden = @{
    Execute = Join-Path $env:SystemRoot 'System32\\wscript.exe'
    Argument = $arguments
  }
  if ($stock.WorkingDirectory) { $hidden.WorkingDirectory = $stock.WorkingDirectory }
  try {
    Stop-Agent $task
    [IO.File]::WriteAllText($launcher, $js, [Text.Encoding]::ASCII)
    Set-ScheduledTask -TaskName $task -Action (New-ScheduledTaskAction @hidden) | Out-Null
    Start-Agent $task
  } catch {
    $problem = $_
    # Windows ignores a start while the task still runs, so a launcher that hangs is ended first.
    try { Stop-Agent $task } catch { Write-Warning $_ }
    Set-ScheduledTask -TaskName $task -Action $stock -ErrorAction Continue | Out-Null
    Start-ScheduledTask -TaskName $task -ErrorAction Continue
    throw $problem
  }
}
try {
  $archive = Join-Path $work 'pi-env.tgz'
  curl.exe -fsSL --proto '=https' --proto-redir '=https' '${archiveUrl}' -o $archive
  if ($LASTEXITCODE -ne 0) { throw 'Could not download pi-env.' }
  if ((Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash -ne '${sha512}') {
    throw 'The pi-env archive failed its SHA-512 integrity check.'
  }
  $binary = "package/bin/pi-env-windows-$arch/pi-env.exe"
  tar.exe -xzf $archive -C $work $binary
  if ($LASTEXITCODE -ne 0) { throw 'Could not unpack pi-env.' }
  $piEnv = Join-Path $work $binary
  $data = (& $piEnv paths --json | Out-String | ConvertFrom-Json).data
  if (!$data) { throw 'Could not find where pi-env keeps its files.' }
  $oldBinary = Join-Path $data 'bin\\pi-env.exe'
  $enrollment = Join-Path $data 'agent.json'
  $oldTask = Get-AgentTask
  Stop-Agent $oldTask
  $gateway = '${origin.replaceAll("'", "''")}'
  if ($code) { $code | & $piEnv install --gateway $gateway --code-stdin }
  else { & $piEnv install --gateway $gateway }
  if ($LASTEXITCODE -ne 0) { throw "pi-env install exited with code $LASTEXITCODE." }
  $installed = $true
  $task = Get-AgentTask
  if ($task) { Hide-Agent $task }
} finally {
  if (!$installed -and $oldTask) { Start-ScheduledTask -TaskName $oldTask -ErrorAction Continue }
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
`;
}
