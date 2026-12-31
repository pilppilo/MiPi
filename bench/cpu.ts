/**
 * How much CPU time workerd used (MIPI-270), read from Linux's own count for each of its threads. It is this machine's CPU
 * and holds V8's compiler and garbage collector, so it isn't what Cloudflare bills or limits.
 */
import { readdirSync, readFileSync } from "node:fs";

const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return ""; // It ended while being read.
  }
};

/** Every process below `pid`, whatever its depth. */
function below(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    // The command stands in parentheses and may hold spaces: the parent is the second field after it.
    const parent = Number(read(`/proc/${name}/stat`).split(") ").at(-1)?.split(" ")[1]);
    children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
  }
  const all: number[] = [];
  for (let next = [pid]; next.length > 0;) {
    next = next.flatMap((one) => children.get(one) ?? []);
    all.push(...next);
  }
  return all;
}

/** The CPU milliseconds the `workerd` started by this process has used so far; undefined where Linux isn't. */
export function workerdCpuMs(): number | undefined {
  if (process.platform !== "linux") return undefined;
  const workers = below(process.pid).filter(
    (pid) => read(`/proc/${pid}/comm`).trim() === "workerd",
  );
  if (workers.length === 0) return undefined;
  let nanoseconds = 0;
  for (const pid of workers)
    for (const thread of readdirSync(`/proc/${pid}/task`))
      nanoseconds += Number(read(`/proc/${pid}/task/${thread}/schedstat`).split(" ")[0]);
  return nanoseconds / 1e6;
}
