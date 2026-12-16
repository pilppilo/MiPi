/** pi-ledger L25: official npm archive and its published SHA-512 integrity, pinned together. */
export const PI_ENV_VERSION = "1.10.0";
const PI_ENV_INTEGRITY =
  "fAcnNifV7dR/glxukumXCOtFKEjKH2+ToX66oCZwwZypAuZ9eekLTJnxw5wVOkTN3zk83s2uqRLSoVLJvPV59w==";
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

function linux(origin: string): string {
  return String.raw`#!/bin/sh
set -eu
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
"$work/$binary" install --gateway '${origin.replaceAll("'", "'\\''")}'
`;
}

function windows(origin: string): string {
  return `$ErrorActionPreference = 'Stop'
$processor = $env:PROCESSOR_ARCHITEW6432
if (!$processor) { $processor = $env:PROCESSOR_ARCHITECTURE }
$arch = switch ($processor) {
  'AMD64' { 'x64' }
  'ARM64' { 'arm64' }
  default { throw 'pi-env needs Windows on x64 or arm64.' }
}
$work = Join-Path ([IO.Path]::GetTempPath()) ('mipi-pi-env-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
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
  & (Join-Path $work $binary) install --gateway '${origin.replaceAll("'", "''")}'
  if ($LASTEXITCODE -ne 0) { throw "pi-env install exited with code $LASTEXITCODE." }
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
`;
}
