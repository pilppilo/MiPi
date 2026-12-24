/** A tool call on a PC with its row in the activity list (`audit.ts`): written before the call starts, settled after. */
import type { Context } from "../../../agent/pi/context.ts";
import type { ToolExecutionResult } from "../../../agent/pi/durable.ts";
import type { AuditEvent, AuditLog, AuditOutcome } from "./audit.ts";
import { ReadRefused } from "./files.ts";
import { ComputersOff } from "./relay.ts";

/**
 * How a failed call ended: `refused` by one of MiPi's rules or because Computers was paused, else `error`. Pi's tools
 * wrap what they catch, so the reason may be a few causes down.
 */
export function failedOutcome(error: unknown): AuditOutcome {
  const seen = new Set<unknown>();
  for (let at = error; at instanceof Error && !seen.has(at); at = at.cause) {
    if (at instanceof ReadRefused || at instanceof ComputersOff) return "refused";
    seen.add(at);
  }
  return "error";
}

/**
 * Runs `work` as one row. The row is there first, as `aborted`: a Stop throws out of the call and a restart runs no more
 * code, and either way a command may really have run. `work` passes on the error behind a result it words itself.
 */
export async function auditedCall(
  log: AuditLog,
  event: Omit<AuditEvent, "kind" | "outcome">,
  context: Context,
  work: (failed: (error: unknown) => void) => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  const id = log.record({ ...event, kind: "tool", outcome: "aborted" });
  const settle = (outcome: AuditOutcome) => {
    // What a stopped call says of itself is only that it was stopped.
    if (outcome !== "ok" && context.abortSignal?.aborted) return;
    try {
      log.settle(id, outcome);
    } catch (error) {
      // The call is over: a list that can't be written must not change what it says.
      console.error("computers.audit", String(error));
    }
  };
  let failure: AuditOutcome | undefined;
  let result: ToolExecutionResult;
  try {
    result = await work((error) => {
      failure = failedOutcome(error);
    });
  } catch (error) {
    settle(failedOutcome(error));
    throw error;
  }
  settle(failure ?? (result.isError === true ? "error" : "ok"));
  return result;
}
