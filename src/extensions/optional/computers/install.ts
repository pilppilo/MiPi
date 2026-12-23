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
 * Both scripts run `pi-env install --force`: the PC gets the pinned version and a restarted agent each time. Without it,
 * from pi-env 1.11.0, an install over the same version with its service running changes nothing, and one over a newer
 * version keeps that (after a rollback, or from another app of Pi's), so neither would repair or match the pin.
 *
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
  printf '%s' "$code" | "$work/$binary" install --force --gateway "$gateway" --code-stdin
else
  "$work/$binary" install --force --gateway "$gateway"
fi
`;
}

/**
 * pi-ledger L25: on Windows pi-env 1.11.0 ends the old agent's task but never waits for it to exit, so replacing its
 * running `pi-env.exe` fails (os error 5), and then it leaves the task stopped. So the script stops the installed agent
 * and waits first, and starts its task again if anything after that fails or is cancelled. It uses the ScheduledTasks
 * cmdlets because Windows PowerShell 5.1 turns `schtasks`' stderr into an error under `Stop`.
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
  $oldAgents = { Get-Process -Name 'pi-env' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $oldBinary } }
  $enrollment = Join-Path $data 'agent.json'
  if (Test-Path -LiteralPath $enrollment) {
    $service = (Get-Content -LiteralPath $enrollment -Raw -Encoding UTF8 | ConvertFrom-Json).service
    if ($service -and $service.kind -eq 'schtasks') { $oldTask = $service.name }
  }
  if ($oldTask) { Stop-ScheduledTask -TaskName $oldTask -ErrorAction SilentlyContinue }
  $deadline = (Get-Date).AddSeconds(10)
  while (@(& $oldAgents).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
  & $oldAgents | Stop-Process -Force -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds(5)
  while (@(& $oldAgents).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
  if (@(& $oldAgents).Count) { throw 'The installed pi-env did not stop.' }
  $gateway = '${origin.replaceAll("'", "''")}'
  if ($code) { $code | & $piEnv install --force --gateway $gateway --code-stdin }
  else { & $piEnv install --force --gateway $gateway }
  if ($LASTEXITCODE -ne 0) { throw "pi-env install exited with code $LASTEXITCODE." }
  $installed = $true
} finally {
  if (!$installed -and $oldTask) { Start-ScheduledTask -TaskName $oldTask -ErrorAction Continue }
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
`;
}
