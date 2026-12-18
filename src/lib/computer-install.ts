/**
 * The one-line commands that install, update or re-pair `pi-env` on the owner's PC (MIPI-164), as Settings → Computers,
 * the chat helper and `scripts/computers.ts` show them. They fetch this MiPi's own install script (`/v1/pair`), which
 * checks and runs the pinned pi-env.
 *
 * A pairing code goes in a variable the script reads, clears and passes on stdin, so it is never in a process's
 * arguments. Every value is single-quoted: in bash and PowerShell nothing inside single quotes expands, and a quote is
 * written `'\''` (bash) or `''` (PowerShell).
 */
export interface InstallCommands {
  readonly linux: string;
  readonly windows: string;
}

const bash = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const powershell = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export function installCommands(origin: string, code?: string): InstallCommands {
  return {
    linux: `curl -fsSL ${bash(`${origin}/v1/pair/install.sh`)} | ${code === undefined ? "" : `MIPI_CODE=${bash(code)} `}sh`,
    windows: `${code === undefined ? "" : `$MipiCode = ${powershell(code)}; `}Invoke-Expression (Invoke-RestMethod ${powershell(`${origin}/v1/pair/install.ps1`)})`,
  };
}
