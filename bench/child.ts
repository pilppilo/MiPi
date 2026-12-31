/** Runs one sample in a process of its own, and leaves nothing of it behind: a workerd left running slows the next. */
import { spawn, spawnSync } from "node:child_process";

const WINDOWS = process.platform === "win32";
const running = new Set<number>();

/** Ends a child with everything it started. On POSIX it leads a process group, so workerd goes with it. */
function killTree(pid: number): void {
  if (WINDOWS) {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Nothing of the group is left.
  }
}

/** Ends whatever still runs. For when the bench itself is stopped. */
export function killRunning(): void {
  for (const pid of running) killTree(pid);
}

/** Runs Node with `args`; rejects with why it failed: how it ended and the end of what it printed. */
export function runNode(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env,
      detached: !WINDOWS,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const { pid } = child;
    let printed = "";
    let timedOut = false;
    if (pid !== undefined) running.add(pid);
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      printed = (printed + text).slice(-4000);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) killTree(pid);
    }, timeoutMs);
    const end = (failure: string | undefined) => {
      clearTimeout(timer);
      if (pid !== undefined) {
        running.delete(pid);
        // Windows can't find a dead process's children, so there only a timeout or a stop ends them.
        if (!WINDOWS) killTree(pid);
      }
      if (failure === undefined) resolve();
      else reject(new Error(`${failure}\n${printed}`.trim()));
    };
    child.on("error", (error) => end(error.message));
    // `exit`, not `close`: a workerd left behind keeps the pipe open.
    child.on("exit", (code, signal) =>
      end(
        timedOut
          ? `stopped after ${timeoutMs / 1000} s`
          : signal !== null
            ? `ended by ${signal}`
            : code === 0
              ? undefined
              : `ended with code ${code}`,
      ),
    );
  });
}
