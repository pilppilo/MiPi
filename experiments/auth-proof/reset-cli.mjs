// The same reset from a terminal: a helper saves the value with Wrangler and opens the setup page. Local experiment only.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCode, setupLink } from "./handoff.mjs";
import { HOUR_MS, random, resetValue, SETTING } from "./reset.mjs";

/** Runs Wrangler's own script with Node, which works the same on Windows. `input` goes to stdin, never into arguments. */
export const wranglerAt = (script) => (args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    // Both, since Wrangler says some of what went wrong on stdout. Shown only when it fails.
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(`Wrangler couldn't run "${args.slice(0, 2).join(" ")}": ${output.trim()}`),
          ),
    );
    // Wrangler may stop without reading it. Its exit code says so.
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });

/**
 * `open(path)` opens a local file in the browser: a link among a program's arguments is there for others on the
 * computer to read. `say` writes to the terminal, which gets the code and never the link.
 */
export async function resetFromTerminal({
  address: given,
  worker,
  interactive,
  fetch,
  wrangler,
  open,
  say,
  confirm,
  wait,
}) {
  if (!interactive)
    throw new Error(
      "Run this in a terminal of your own. It shows a code that must not end up in a log.",
    );
  // The origin alone, however it was typed. It also goes into the page that opens the link.
  const url = URL.canParse(given) ? new URL(given) : undefined;
  if (url?.protocol !== "https:")
    throw new Error("Give the full address of your MiPi, with https://.");
  const address = url.origin;
  const ask = (path, init) =>
    fetch(address + path, {
      ...init,
      headers: { origin: address, ...init?.headers },
      redirect: "error",
    });
  const about = await ask("/reset");
  if (!about.ok) throw new Error(`${address} doesn't answer as a MiPi that can reset its sign-in.`);
  const { installation, now } = await about.json();
  if (!(await confirm(`Set up sign-in again for ${address}, on the Worker "${worker}"?`)))
    return false;
  // Wrangler makes a new Worker when it is told to save a secret in one that doesn't exist. This fails instead.
  await wrangler(["secret", "list", "--name", worker]);

  const ticket = random();
  const code = makeCode(randomBytes(8));
  const expires = now + HOUR_MS;
  const value = resetValue({ installation, expires, proof: `${ticket}.${code}` });
  await wrangler(["secret", "put", SETTING, "--name", worker], value);
  say("Saved. Waiting for Cloudflare to roll it out.");

  /** Asks until the state is one of these, and says which. Any other answer means: not yet. */
  const until = async (states, tries) => {
    for (let n = 0; n < tries; n++) {
      const state = await ask("/reset/status", {
        method: "POST",
        headers: { "x-reset": `${expires}.${ticket}.${code}` },
      })
        .then(async (response) => (response.ok ? (await response.json()).state : undefined))
        .catch(() => undefined);
      if (states.includes(state)) return state;
      await wait(Math.min(1_000 * 2 ** n, 15_000));
    }
    return undefined;
  };
  if ((await until(["ready", "replaced", "expired"], 24)) !== "ready")
    throw new Error(`${address} doesn't see the new setting. Is "${worker}" the Worker behind it?`);

  // In a folder only this user can read, and gone once the page was opened.
  const folder = await mkdtemp(join(tmpdir(), "mipi-reset-"));
  try {
    const file = join(folder, "open.html");
    const link = JSON.stringify(setupLink(address, expires, ticket));
    await writeFile(
      file,
      `<!doctype html><meta name="referrer" content="no-referrer"><script>location.replace(${link})</script>`,
      { mode: 0o600 },
    );
    say(`Enter this code on the page that opens: ${code.slice(0, 4)}-${code.slice(4)}`);
    await open(file);
    const end = await until(["opened", "done", "replaced", "expired"], 40);
    if (end !== "opened" && end !== "done")
      throw new Error(
        "The code wasn't entered yet, so this stops waiting. If the page is still open, it takes the code until the hour is over. Otherwise run this again.",
      );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  say("The page has it from here.");
  return true;
}
