/**
 * Which plug calls only read (`plugs/reads.ts`, MIPI-198 section 5), pinned on the real tool names of the directory's
 * services as their docs and servers listed them in December 2026. A read missed costs a card; a change taken for a read
 * goes out unasked, so that list is the one to extend.
 */
import { describe, expect, it } from "vitest";
import { PLUG_DIRECTORY } from "../src/extensions/optional/plugs/directory.ts";
import { callReads, toolReads } from "../src/extensions/optional/plugs/reads.ts";

const plugOf = (id: string) => {
  const entry = PLUG_DIRECTORY.find((one) => one.id === id);
  if (entry === undefined) throw new Error(`No directory entry ${id}`);
  return { name: entry.name, url: entry.url };
};
const schema = (...names: string[]) =>
  JSON.stringify({
    type: "object",
    properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
  });
const words = (text: string) => text.trim().split(/\s+/);

/** Tools told by their name alone. */
const BY_NAME: Record<string, { readonly reads: string; readonly changes: string }> = {
  github: {
    reads: `get_job_logs get_code_scanning_alert list_code_scanning_alerts get_me get_team_members get_teams
      get_dependabot_alert list_dependabot_alerts get_discussion get_discussion_comments list_discussions get_gist
      list_gists get_repository_tree get_label list_label list_issue_types list_issues search_issues
      get_notification_details list_notifications get_commit list_commits get_file_contents list_branches list_tags
      get_latest_release list_releases search_code search_repositories search_users list_pull_requests
      search_pull_requests get_workflow_run get_workflow_run_logs`,
    changes: `assign_copilot_to_issue request_copilot_review create_gist update_gist add_issue_comment
      update_issue_comment dismiss_notification manage_notification_subscription create_repository_ruleset
      create_branch create_or_update_file create_repository delete_file fork_repository push_files merge_pull_request
      update_pull_request create_pull_request run_workflow star_repository`,
  },
  linear: {
    reads: `list_comments list_cycles get_document list_documents get_issue list_issues list_issue_statuses
      get_issue_status list_issue_labels list_projects get_project list_milestones get_milestone list_teams get_team
      list_users get_user search_documentation list_diffs get_diff`,
    changes: `save_issue save_comment save_project save_milestone create_issue_label create_attachment
      delete_attachment prepare_attachment_upload create_issue update_issue`,
  },
  notion: {
    reads: `notion-search notion-fetch notion-get-self notion-get-comments notion-get-teams notion-get-users
      notion-get-async-task notion-list-recent-pages`,
    changes: `notion-create-pages notion-update-page notion-move-pages notion-duplicate-page notion-create-database
      notion-update-data-source notion-create-comment notion-query-data-sources
      notion-query-multiple-data-sources`,
  },
  atlassian: {
    reads: `getJiraIssue searchJiraIssuesUsingJql getVisibleJiraProjects listJiraProjects getConfluencePage
      getConfluencePageInlineComments getJiraIssueRemoteIssueLinks lookupJiraAccountId search fetch
      getAccessibleAtlassianResources atlassianUserInfo`,
    changes: `createJiraIssue editJiraIssue addCommentToJiraIssue transitionJiraIssue createConfluencePage
      updateConfluencePage submitMcpFeedback`,
  },
  stripe: {
    reads: `get_stripe_account_info retrieve_balance list_coupons list_customers list_disputes list_invoices
      list_payment_intents list_prices list_products list_subscriptions search_stripe_resources
      fetch_stripe_resources search_stripe_documentation stripe_api_search`,
    changes: `create_coupon create_customer create_product create_price create_payment_link create_invoice
      create_invoice_item finalize_invoice create_refund cancel_subscription update_subscription update_dispute`,
  },
  supabase: {
    reads: `list_tables list_extensions list_migrations get_logs get_advisors get_project_url list_projects
      get_project list_organizations get_organization get_cost list_edge_functions get_edge_function list_branches
      list_storage_buckets get_storage_config`,
    changes: `apply_migration execute_sql query_logs create_project pause_project restore_project confirm_cost
      deploy_edge_function create_branch delete_branch merge_branch reset_branch rebase_branch
      update_storage_config generate_typescript_types`,
  },
  sentry: {
    reads: `whoami find_organizations find_teams find_projects find_releases find_dsns get_issue_details
      get_issue_tag_values get_trace_details get_event_attachment get_sentry_resource search_events search_issues
      search_issue_events search_sentry_tools search_docs get_doc`,
    changes: `update_issue create_team create_project update_project create_dsn execute_sentry_tool
      analyze_issue_with_seer`,
  },
  exa: {
    reads: "web_search_exa web_search_advanced_exa web_fetch_exa get_code_context_exa",
    changes: "agent_run deep_researcher_start",
  },
  context7: { reads: "resolve-library-id query-docs get-library-docs", changes: "" },
  deepwiki: { reads: "read_wiki_structure read_wiki_contents ask_question", changes: "" },
  "cloudflare-docs": {
    reads: "search_cloudflare_documentation",
    changes: "migrate_pages_to_workers_guide",
  },
  cloudflare: { reads: "docs whoami", changes: "execute submit_feedback usage_alert" },
};

describe("a plug tool told by its name", () => {
  it.each(Object.entries(BY_NAME))("%s", (id, { reads, changes }) => {
    const plug = plugOf(id);
    const told = (names: string) =>
      words(names)
        .filter((name) => name !== "")
        .map((name) => {
          const tool = { name, inputSchema: schema("query", "id") };
          expect(toolReads(plug, tool), name).toBe(callReads(plug, tool, {}) ? "always" : "never");
          return [name, callReads(plug, tool, {})];
        });
    expect(told(reads).filter(([, read]) => !read)).toEqual([]);
    expect(told(changes).filter(([, read]) => read)).toEqual([]);
  });

  it("doesn't fall for a changing word anywhere, a joined second verb, or a service named like one", () => {
    const plug = { name: "Send", url: "https://mcp.example.com/mcp" };
    for (const name of words(`clear_list get_or_create_user find_and_replace search_and_ping list-delete getAndSet
      get_share_link fetch_export get_pay_link find_and_kill list_copy
      send_get readWrite update get-then-post emptyTrash mark_read 列出`)) {
      expect(callReads(plug, { name, inputSchema: "{}" }, {}), name).toBe(false);
    }
    // The service's own name in front is passed over, as is a namespace.
    const acme = { name: "Acme Notes", url: "https://mcp.acme.example/mcp" };
    for (const name of ["acme_list_notes", "notes-search", "acme:get_note", "mcp_acme_fetch"]) {
      expect(callReads(acme, { name, inputSchema: "{}" }, {}), name).toBe(true);
    }
  });

  it("doesn't take a service's name for a reason to skip a changing word (Pay's pay_list)", () => {
    for (const [service, name] of [
      ["Pay", "pay_list"],
      ["Share", "share_get"],
      ["Sign", "sign_fetch"],
    ] as const) {
      const plug = { name: service, url: "https://mcp.example.com/mcp" };
      expect(callReads(plug, { name, inputSchema: "{}" }, {}), name).toBe(false);
    }
  });

  it("never trusts a schema or a name it can't read", () => {
    const plug = plugOf("linear");
    expect(callReads(plug, { name: "list_issues", inputSchema: "not json" }, {})).toBe(true);
    expect(callReads(plug, { name: "", inputSchema: "null" }, {})).toBe(false);
    // Another service's reads don't count here.
    expect(callReads(plug, { name: "whoami", inputSchema: "{}" }, {})).toBe(false);
  });
});

describe("a plug tool told by its action", () => {
  const plane = plugOf("plane");
  const github = plugOf("github");

  it("takes Plane's action and GitHub's method, and only when it is given", () => {
    const call = (plug: typeof plane, name: string, argument: string, value: unknown) =>
      callReads(plug, { name, inputSchema: schema(argument, "id") }, { [argument]: value });
    for (const value of words(`list list_archived retrieve retrieve_by_identifier search count
      read_description_image`)) {
      expect(call(plane, "workitem", "action", value), value).toBe(true);
    }
    for (const value of words(`create update delete archive manage_assignee manage_label set_collection
      attach_to_workitem detach_from_workitem`)) {
      expect(call(plane, "workitem", "action", value), value).toBe(false);
    }
    for (const [name, value] of [
      ["pull_request_read", "get_review_comments"],
      ["pull_request_read", "get_diff"],
      ["issue_read", "get_sub_issues"],
      ["actions_get", "get_workflow_run"],
      ["actions_list", "list_workflow_runs"],
      ["repository_ruleset_read", "get_rules_for_branch"],
    ] as const) {
      expect(call(github, name, "method", value), `${name} ${value}`).toBe(true);
    }
    for (const [name, value] of [
      ["issue_write", "create"],
      ["sub_issue_write", "add"],
      ["label_write", "delete"],
      ["discussion_comment_write", "mark_answer"],
      ["actions_run_trigger", "run_workflow"],
      // A changing tool stays one whatever its method claims.
      ["issue_write", "get"],
    ] as const) {
      expect(call(github, name, "method", value), `${name} ${value}`).toBe(false);
    }
    const workitem = { name: "workitem", inputSchema: schema("action") };
    expect(callReads(plane, workitem, {})).toBe(false);
    expect(callReads(plane, workitem, { action: ["list"] })).toBe(false);
    // Read by name, changing by action; and two of them must both read.
    expect(callReads(plane, { name: "search", inputSchema: "{}" }, { action: "delete" })).toBe(
      false,
    );
    expect(callReads(plane, workitem, { action: "list", operation: "delete" })).toBe(false);
  });

  it("tells plug_list whether every action reads, some do, or none", () => {
    const tool = (choices?: readonly string[]) => ({
      name: "workitem",
      inputSchema: JSON.stringify({
        properties: { action: choices === undefined ? { type: "string" } : { enum: choices } },
      }),
    });
    expect(toolReads(plane, tool())).toBe("some");
    expect(toolReads(plane, tool(["list", "create"]))).toBe("some");
    expect(toolReads(plane, tool(["list", "retrieve"]))).toBe("always");
    expect(toolReads(plane, tool(["create", "delete"]))).toBe("never");
  });
});

describe("a plug tool that takes code", () => {
  it("is never a plain read, whatever it is called", () => {
    for (const [id, name, argument] of [
      ["cloudflare", "search", "code"],
      ["supabase", "search_docs", "graphql_query"],
      ["linear", "get_issue", "sql"],
      ["linear", "list_issues", "shellCommand"],
    ] as const) {
      const tool = { name, inputSchema: schema(argument) };
      expect(callReads(plugOf(id), tool, { [argument]: "x" }), `${id} ${name}`).toBe(false);
      // Also when the call leaves it out, or the kept schema doesn't name it.
      expect(callReads(plugOf(id), tool, {})).toBe(false);
      expect(callReads(plugOf(id), { name, inputSchema: "{}" }, { [argument]: "x" })).toBe(false);
      expect(toolReads(plugOf(id), tool)).toBe("never");
    }
  });

  it("nor when the code or a changing action sits inside another argument", () => {
    const linear = plugOf("linear");
    const nested = (...names: string[]) =>
      JSON.stringify({
        properties: {
          input: { type: "object", properties: Object.fromEntries(names.map((n) => [n, {}])) },
        },
      });
    for (const name of ["sql", "graphql", "shellCommand"]) {
      const tool = { name: "list_issues", inputSchema: nested(name) };
      expect(callReads(linear, tool, {}), name).toBe(false);
      expect(toolReads(linear, tool), name).toBe("never");
      const unlisted = { name: "list_issues", inputSchema: "{}" };
      expect(callReads(linear, unlisted, { input: [{ [name]: "x" }] }), name).toBe(false);
    }
    const tool = { name: "fetch", inputSchema: nested("method") };
    expect(toolReads(linear, tool)).toBe("some");
    expect(callReads(linear, tool, { input: { method: "GET" } })).toBe(true);
    expect(callReads(linear, tool, { input: { method: "DELETE" } })).toBe(false);
    expect(callReads(linear, tool, {})).toBe(true);
  });
});
