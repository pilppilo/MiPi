/**
 * Runs the deployed Worker's edX login probe (MIPI-106) and prints its report: `POST /api/admin/probe/edx-login`
 * with the lane's admin credentials, as the deploy and heartbeat do. The report holds statuses and names, never a
 * cookie or token value. Temporary, with the route.
 *
 *   WORKER_URL=https://mipi-staging.<subdomain>.workers.dev node scripts/login-probe.ts
 */
import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { adminClientFromEnv } from "./admin-client.ts";

interface Report {
  readonly verdict: string;
  readonly steps: readonly unknown[];
}

const { values } = parseArgs({ options: { url: { type: "string" } } });
const url = values.url ?? process.env.WORKER_URL;
if (!url) throw new Error("Set WORKER_URL or pass --url.");
const report = await adminClientFromEnv(url, process.env)<Report>(
  "POST",
  "/api/admin/probe/edx-login",
);
const text = JSON.stringify(report, null, 2);
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    `### edX login probe (${process.env.TARGET ?? "lane"})\n\n**${report.verdict}**\n\n\`\`\`json\n${text}\n\`\`\`\n`,
  );
}
