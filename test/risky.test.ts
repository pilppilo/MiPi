import { describe, expect, it } from "vitest";
import { riskyChange } from "../src/extensions/optional/plugs/risky.ts";

const risky = (tool: string, args: Record<string, unknown> = {}, plug = "Plane") =>
  riskyChange(
    { name: plug, url: "https://x.example/mcp" },
    { name: tool, inputSchema: "{}" },
    args,
  );

type Call = [tool: string, args?: Record<string, unknown>, plug?: string];

describe("a plug change", () => {
  it.each<Call>([
    ["create_issue"],
    ["add_issue_comment"],
    ["createJiraIssue"],
    ["notion-create-pages", {}, "Notion"],
    ["workitem", { action: "update" }],
    ["workitem_comment", { action: "create" }],
    ["create_event", { title: "Dentist" }],
  ])("is ordinary when it makes or edits an everyday item: %s", (...[tool, args, plug]: Call) => {
    expect(risky(tool, args, plug)).toBe(false);
  });

  it.each<Call>([
    ["delete_issue"],
    ["send_email"],
    ["post_message"],
    ["create_transfer"],
    ["merge_pull_request"],
    ["push_files"],
    ["add_collaborator"],
    ["create_repository"],
    ["create_webhook"],
    ["deploy_page"],
    ["create_shared_link"],
    ["workitem", { action: "delete" }],
    ["workitem", { action: 1 }],
    ["execute_sql", { query: "select 1" }],
    ["update_item", { code: "x" }],
    ["create_event", { attendees: ["a@b.example"] }],
    ["update_page", { visibility: "public" }],
    ["frobnicate"],
    ["create_frobnicator"],
    ["mail"],
  ])("is risky otherwise, and when nothing recognises it: %s %j", (...[tool, args]: Call) => {
    expect(risky(tool, args)).toBe(true);
  });
});
