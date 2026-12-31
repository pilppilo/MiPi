/** The comparison template: one report as Markdown, for a pull request or a Plane comment. */
import type { Report, ReportRow, Side } from "./run.ts";
import { type Unit, worseButShown } from "./verdict.ts";

const number = (value: number, unit: Unit): string =>
  unit === "ms" ? value.toFixed(1) : Math.round(value).toLocaleString("en-US");
const signed = (value: number, unit: Unit): string => {
  const text = number(Math.abs(value), unit);
  return Number(text.replaceAll(",", "")) === 0 ? text : `${value < 0 ? "-" : "+"}${text}`;
};
const side = (value: Side | undefined, unit: Unit): string =>
  value === undefined
    ? "not measured"
    : `${number(value.median, unit)}${value.p95 === undefined ? "" : ` (P95 ${number(value.p95, unit)})`}, n=${value.n}`;

function verdict({ verdict }: ReportRow): string {
  switch (verdict.kind) {
    case "incomplete":
      return `incomplete: missing in rounds ${[...new Set([...verdict.base, ...verdict.head])].sort((a, b) => a - b).join(", ")}`;
    case "regressed":
    case "improved":
    case "unchanged":
    case "withheld":
    case "new":
    case "gone":
    case "invalid":
    case "none":
      return verdict.kind;
    default: {
      const _: never = verdict;
      return "";
    }
  }
}

const kib = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KiB`;

export function renderReport(report: Report): string {
  const { arms, protocol, environment: env } = report;
  const grown = arms.head.gzipBytes - arms.base.gzipBytes;
  const worse = worseButShown(report.rows);
  const outcome =
    report.outcome === "diagnostic"
      ? "diagnostic only, no verdict"
      : report.outcome === "no regression"
        ? "no warm turn regression"
        : report.outcome;
  const headline =
    worse.length === 0
      ? outcome
      : `${outcome}, ${report.outcome === "no regression" ? "but" : "and"} ${worse.length} shown ${worse.length === 1 ? "metric" : "metrics"} got worse`;
  const row = (r: ReportRow) => {
    const { unit, name, decides, tolerance } = r.metric;
    const change =
      r.change === undefined
        ? "not measured"
        : `${signed(r.change.median, unit)} [${signed(r.change.low, unit)}, ${signed(r.change.high, unit)}] ${unit}`;
    return `| ${name}${decides ? "" : " *"} | ${side(r.base, unit)} | ${side(r.head, unit)} | ${change} | ${number(tolerance, unit)} | ${verdict(r)} |`;
  };
  const confidence = report.rows.find(({ change }) => change !== undefined)?.change?.confidence;
  return [
    `## MiPi Bench: ${headline}`,
    "",
    `- **Base:** ${arms.base.ref} (${arms.base.commit.slice(0, 7)}). **Head:** ${arms.head.ref} (${arms.head.commit.slice(0, 7)}).`,
    `- **Case:** ${protocol.case}, seed ${protocol.seed}, ${protocol.rounds} paired rounds (${protocol.order}). Per arm and round: a first turn, ${protocol.warmupTurns} warmup turns dropped, ${protocol.measuredTurns} warm turns, ${protocol.streamedTurns} streamed turns.`,
    ...(protocol.headFault.kind === "none"
      ? []
      : [`- **Fault put into the head's mock:** ${JSON.stringify(protocol.headFault)}`]),
    `- **Worker size, gzipped modules:** ${kib(arms.base.gzipBytes)} → ${kib(arms.head.gzipBytes)} (${signed(grown, "bytes")} bytes). Exact; never decides.`,
    `- **Tolerance:** ${report.noise}`,
    ...worse.map((name) => `- **Got worse, never decides:** ${name}`),
    ...report.notes.map((note) => `- **Note:** ${note}`),
    ...report.problems.slice(0, 6).map((problem) => `- **Invalid:** ${problem}`),
    ...(report.problems.length > 6
      ? [`- **Invalid:** ${report.problems.length - 6} more, in the JSON.`]
      : []),
    "",
    `| Metric | Base median | Head median | Paired change${confidence === undefined ? "" : ` [${(confidence * 100).toFixed(1)}% interval]`} | Tolerance | Verdict |`,
    "| --- | --- | --- | --- | --- | --- |",
    ...report.rows.map(row),
    "",
    "\\* Shown, never decides.",
    "",
    `Not measured: ${report.unavailable.join("; ")}.`,
    "",
    `Machine: ${env.cpu}, ${env.cores} cores, ${env.platform} ${env.arch}, Node ${env.node}, workerd ${env.workerd}. Harness ${report.harness.commit.slice(0, 7)}${report.harness.dirty ? " with uncommitted changes" : ""}. Run ${report.runId}, ${report.startedAt}.`,
    "",
  ].join("\n");
}
