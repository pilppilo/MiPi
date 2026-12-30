/** The controls `verify` runs: what the bench must say about builds whose difference is known. */
import type { CaseId, Fault } from "./cases.ts";
import type { Report } from "./run.ts";
import type { Outcome } from "./verdict.ts";

export type Control = {
  readonly name: string;
  readonly caseId: CaseId;
  readonly fault: Fault;
  readonly rounds: number;
  readonly expected: readonly Outcome[];
  /** Words one of the report's problems must hold, so a run can't be invalid for another reason and pass. */
  readonly because?: string;
};

export const DELAY_MS = 50;
export const ROUNDS = 10;
/** One in each order. A wrong turn invalidates a run whatever the number of rounds. */
const INVALID_ROUNDS = 2;

const wrong = (name: string, caseId: CaseId, fault: Fault, because: string): Control => ({
  name,
  caseId,
  fault,
  rounds: INVALID_ROUNDS,
  expected: ["invalid"],
  because,
});

/** An identical pair may be withheld on a noisy machine. It must never be called faster, slower or invalid. */
const identical = (name: string, caseId: CaseId): Control => ({
  name,
  caseId,
  fault: { kind: "none" },
  rounds: ROUNDS,
  expected: ["no regression", "withheld"],
});

export const CONTROLS: readonly Control[] = [
  identical("identical-1", "garden-plain"),
  identical("identical-2", "garden-plain"),
  identical("identical-tool", "garden-tool"),
  {
    name: `wait-${DELAY_MS}ms`,
    caseId: "garden-plain",
    fault: { kind: "delay", ms: DELAY_MS },
    rounds: ROUNDS,
    expected: ["regressed"],
  },
  wrong("extra-request", "garden-plain", { kind: "extra-request" }, "2 model requests, expected 1"),
  wrong("missing-answer", "garden-plain", { kind: "missing-answer" }, "no answer"),
  wrong("stale-answer", "garden-plain", { kind: "stale-answer" }, "wrong answer"),
  wrong("longer-answer", "garden-plain", { kind: "longer-answer" }, "wrong answer"),
  wrong("moved-calls", "garden-tool", { kind: "moved-calls" }, "tools called"),
];

/** What the report got wrong about `control`; empty when it behaved. */
export function controlProblems(control: Control, report: Report): string[] {
  const problems: string[] = [];
  if (!control.expected.includes(report.outcome))
    problems.push(`said "${report.outcome}", expected ${control.expected.join(" or ")}`);
  const { because } = control;
  if (because !== undefined && !report.problems.some((problem) => problem.includes(because)))
    problems.push(`no problem says "${because}"`);
  if (report.outcome === "invalid" && report.rows.some(({ verdict }) => verdict.kind !== "invalid"))
    problems.push("an invalid run gave a speed verdict");
  // Only the head has a fault: a problem in the base arm is the bench's own.
  if (report.problems.some((problem) => /^round \d+ base/.test(problem)))
    problems.push("the arm without a fault went wrong too");
  const deciding = report.rows.filter(({ metric }) => metric.decides);
  if (deciding.some(({ verdict }) => verdict.kind === "improved")) problems.push("called faster");
  if (control.fault.kind === "delay") {
    const whole = deciding.find(({ metric }) => metric.name.endsWith("stored answer"))?.change;
    // The wait is a floor. Timers fire late, so it may show longer, never much shorter.
    if (
      whole === undefined ||
      whole.median < control.fault.ms * 0.9 ||
      whole.median > control.fault.ms * 1.5
    )
      problems.push(`a ${control.fault.ms} ms wait showed as ${whole?.median.toFixed(1)} ms`);
  }
  return problems;
}
