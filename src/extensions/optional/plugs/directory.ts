/**
 * The Plugs directory (MIPI-144): well-known MCP services, their official Streamable HTTP addresses and how each signs
 * in cleanly from chat. One list for both doors into it: `plug_directory` in chat, and Settings → Plugs' quick add
 * (sent with `GET /api/plugs`). It lives here, in the optional extension, so removing Plugs leaves none of it behind.
 *
 * Entries may suggest a trust (MIPI-154) and name the tools that publish; Settings only shows these, never applies
 * them for the owner. An entry may also name reads that the name rule misses (`reads.ts`, MIPI-199).
 *
 * `plug_directory` only reads this static list: no network, nothing remote, so it is neither untrusted nor gated.
 * Every entry is HTTPS on a public host (`test/plugs-directory.test.ts`); none is a legacy `/sse` address.
 */
import type { ToolRegistration } from "../../../agent/pi/durable.ts";
import { obj, opt, str } from "../../../agent/pi/schema.ts";
import type { PlugDirectoryEntry } from "../../../lib/plugs.ts";
import { toolText } from "./text.ts";

export const PLUG_DIRECTORY_TOOL = "plug_directory";

/**
 * GitHub MCP tools that write somewhere others can read (MIPI-154): on a public repository, an issue, comment, pull
 * request, file or gist is published. Settings offers to set them to Ask first when the owner trusts GitHub.
 */
const GITHUB_PUBLIC_WRITE_TOOLS: readonly string[] = [
  "add_issue_comment",
  "add_comment_to_pending_review",
  "add_sub_issue",
  "create_and_submit_pull_request_review",
  "create_branch",
  "create_gist",
  "create_issue",
  "create_or_update_file",
  "create_pull_request",
  "create_pull_request_review",
  "create_repository",
  "delete_file",
  "fork_repository",
  "issue_write",
  "merge_pull_request",
  "pull_request_review_write",
  "push_files",
  "sub_issue_write",
  "submit_pending_pull_request_review",
  "update_gist",
  "update_issue",
  "update_pull_request",
  "update_pull_request_branch",
];

/** GitHub's reads that the name rule takes for changes (MIPI-199): a workflow's runs, by tool name or `method`. */
const GITHUB_READ_TOOLS: readonly string[] = [
  "get_workflow_run",
  "get_workflow_run_logs",
  "get_workflow_run_logs_url",
  "get_workflow_run_usage",
  "list_workflow_run_artifacts",
];

export const PLUG_DIRECTORY: readonly PlugDirectoryEntry[] = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    aliases: ["cf", "workers", "cloudflare api"],
    url: "https://mcp.cloudflare.com/mcp",
    auth: "oauth",
    description: "Manage a Cloudflare account: Workers, DNS, zones, R2, D1 and more.",
    // `whoami` returns the signed-in account and takes nothing. `search` and `execute` run JavaScript: never here.
    readTools: ["docs", "whoami"],
    docsUrl:
      "https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/",
    suggestedTrust: "mine",
  },
  {
    id: "cloudflare-docs",
    name: "Cloudflare Docs",
    aliases: ["cf docs", "cloudflare documentation"],
    url: "https://docs.mcp.cloudflare.com/mcp",
    auth: "none",
    description: "Search Cloudflare's developer documentation. Public, no sign-in.",
    docsUrl:
      "https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/",
  },
  {
    id: "github",
    name: "GitHub",
    aliases: ["gh", "github copilot", "git hub"],
    url: "https://api.githubcopilot.com/mcp/",
    // GitHub refuses dynamic client registration and wants a confidential client: a token signs in cleanly.
    auth: "secret",
    secretHint: "Authorization: Bearer <GitHub personal access token>",
    description: "Repositories, issues, pull requests and Actions on GitHub.",
    docsUrl:
      "https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-your-ide/set-up-the-github-mcp-server",
    suggestedTrust: "mine",
    // Tools that write where others can read it (a public repository's issues, pull requests, files and gists).
    publicWriteTools: GITHUB_PUBLIC_WRITE_TOOLS,
    readTools: GITHUB_READ_TOOLS,
  },
  {
    id: "plane",
    name: "Plane",
    aliases: ["plane.so", "makeplane"],
    url: "https://mcp.plane.so/http/api-key/mcp",
    auth: "secret",
    secretHint: "Authorization: Bearer <Plane API token>",
    requiredHeaders: [
      {
        name: "X-Workspace-slug",
        placeholder: "your-workspace-slug",
        hint: "The workspace's slug, from its Plane address",
      },
    ],
    description: "Work items, projects, cycles and pages in a Plane workspace.",
    docsUrl: "https://developers.plane.so/dev-tools/mcp-server",
    suggestedTrust: "mine",
  },
  {
    id: "linear",
    name: "Linear",
    aliases: ["linear.app"],
    url: "https://mcp.linear.app/mcp",
    auth: "oauth",
    description: "Issues, projects and comments in Linear.",
    docsUrl: "https://linear.app/docs/mcp",
    suggestedTrust: "mine",
  },
  {
    id: "notion",
    name: "Notion",
    aliases: ["notion.so"],
    url: "https://mcp.notion.com/mcp",
    auth: "oauth",
    description: "Search, read and edit Notion pages and databases.",
    docsUrl: "https://developers.notion.com/docs/mcp",
  },
  {
    id: "exa",
    name: "Exa",
    aliases: ["exa.ai", "web search", "search"],
    // MIPI-151: keyless Exa answers 403 to a network path it can't verify, as Cloudflare Workers' is; `?login` asks
    // for Exa's OAuth sign-in (exa.ai/mcp), which registers MiPi itself (RFC 7591).
    url: "https://mcp.exa.ai/mcp?login",
    auth: "oauth",
    description: "Web search and page contents. Signs in with your Exa account.",
    docsUrl: "https://exa.ai/mcp",
    // Exa answers with public web results: nothing it says is the owner's private data (MIPI-154).
    suggestedTrust: "public",
  },
  {
    id: "context7",
    name: "Context7",
    aliases: ["library docs", "upstash"],
    url: "https://mcp.context7.com/mcp",
    auth: "none",
    description: "Up-to-date documentation and code examples for software libraries. Public.",
    readTools: ["resolve-library-id", "query-docs"],
    docsUrl: "https://github.com/upstash/context7",
  },
  {
    id: "deepwiki",
    name: "DeepWiki",
    aliases: ["deep wiki", "devin", "repository docs"],
    url: "https://mcp.deepwiki.com/mcp",
    auth: "none",
    description: "Documentation and answers about public GitHub repositories. Public.",
    readTools: ["ask_question"],
    docsUrl: "https://docs.devin.ai/work-with-devin/deepwiki-mcp",
  },
  {
    id: "sentry",
    name: "Sentry",
    aliases: ["sentry.io", "errors"],
    url: "https://mcp.sentry.dev/mcp",
    auth: "oauth",
    description: "Errors, issues and releases in Sentry.",
    readTools: ["whoami"],
    docsUrl: "https://docs.sentry.io/product/sentry-mcp/",
  },
  {
    id: "stripe",
    name: "Stripe",
    aliases: ["payments"],
    url: "https://mcp.stripe.com",
    auth: "oauth",
    description: "Customers, payments and billing in a Stripe account, and Stripe's docs.",
    readTools: ["stripe_api_search"],
    docsUrl: "https://docs.stripe.com/mcp",
  },
  {
    id: "supabase",
    name: "Supabase",
    aliases: ["postgres"],
    url: "https://mcp.supabase.com/mcp",
    auth: "oauth",
    description: "Supabase projects: databases, tables, functions and logs.",
    docsUrl: "https://supabase.com/docs/guides/getting-started/mcp",
  },
  {
    id: "atlassian",
    name: "Atlassian",
    aliases: ["jira", "confluence", "compass", "rovo"],
    // Atlassian MCP v2: the address its v1-to-v2 upgrade guide names for every client (v1 and /v1/mcp/authv2 retire).
    url: "https://mcp.atlassian.com/v2/mcp",
    auth: "oauth",
    description: "Jira issues, Confluence pages and Compass components (Atlassian Cloud).",
    readTools: ["atlassianUserInfo"],
    docsUrl:
      "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/",
  },
];

/** An address without its trailing slashes, query or fragment, lowercased host: for matching a URL to an entry. */
function addressKey(url: string): string | undefined {
  const parsed = URL.parse(url.trim());
  if (parsed === null) return undefined;
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
}

/** The directory entry at this exact address, if any. */
export function directoryEntryFor(url: string): PlugDirectoryEntry | undefined {
  const wanted = addressKey(url);
  return wanted === undefined
    ? undefined
    : PLUG_DIRECTORY.find((entry) => addressKey(entry.url) === wanted);
}

/** Host labels that say nothing about the service: `mcp.linear.app` is Linear. */
const GENERIC_LABELS = new Set(["mcp", "api", "www", "app", "docs", "http", "server", "remote"]);

/**
 * A plug's name when the bot gives none: the directory's for a known address, else the service's own label from the
 * host (`mcp.example.com` → `Example`). Always 1 to 80 characters, so `checkName` takes it.
 */
export function defaultPlugName(url: string): string {
  const known = directoryEntryFor(url);
  if (known !== undefined) return known.name;
  const host = URL.parse(url.trim())?.hostname.toLowerCase() ?? "";
  const labels = host.split(".").filter((label) => label !== "");
  // Drop the top-level domain (and a two-letter country's second level, as in example.co.uk), then generic labels.
  const named = labels.slice(0, Math.max(1, labels.length - 1));
  if (named.length > 1 && /^(co|com|org|net|ac|gov)$/.test(named.at(-1)!)) named.pop();
  const label =
    [...named].reverse().find((part) => !GENERIC_LABELS.has(part)) ?? named.at(-1) ?? "Plug";
  const clean = label.replace(/[^a-z0-9-]/g, "").slice(0, 80);
  return clean === "" ? "Plug" : clean[0]!.toUpperCase() + clean.slice(1);
}

/** The entries a query names, by id, name, alias or description, any case. */
export function searchDirectory(query: string): readonly PlugDirectoryEntry[] {
  const wanted = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (wanted === "") return PLUG_DIRECTORY;
  const words = wanted.split(" ");
  // A short alias (`gh`, `cf`) counts only as a whole word of the query, never inside another word.
  const aliasMatches = (alias: string) =>
    alias.includes(wanted) ||
    words.includes(alias) ||
    (alias.length >= 4 && wanted.includes(alias));
  return PLUG_DIRECTORY.filter(
    ({ id, name, aliases, description }) =>
      id.includes(wanted) ||
      name.toLowerCase().includes(wanted) ||
      words.includes(name.toLowerCase()) ||
      aliases.some(aliasMatches) ||
      description.toLowerCase().includes(wanted),
  );
}

/** One entry as the bot reads it: everything it needs to call `plug_add`, on a few lines. */
function entryText(entry: PlugDirectoryEntry): string {
  const lines = [
    `- ${entry.name} (id ${entry.id}): ${entry.description}`,
    `  url: ${entry.url}`,
    `  auth: ${entry.auth}${entry.secretHint === undefined ? "" : ` (${entry.secretHint})`}`,
    ...(entry.requiredHeaders ?? []).map(
      (header) =>
        `  required header: ${header.name}: <${header.placeholder}>${header.hint === undefined ? "" : ` (${header.hint})`}`,
    ),
  ];
  return lines.join("\n");
}

type DirectoryArgs = { readonly query?: string };

export const plugDirectoryTool: ToolRegistration = {
  name: PLUG_DIRECTORY_TOOL,
  description:
    "Look up well-known MCP services in MiPi's built-in directory: each one's official address and how it signs in. Use it before asking the owner for an address when they name a service to connect. With no query, lists the whole directory.",
  parameters: obj({
    query: opt(
      str({
        maxLength: 100,
        description: "A service's name or what it does, such as GitHub or web search",
      }),
    ),
  }),
  replay: "safe",
  execute: async (rawArgs) => {
    const { query } = rawArgs as DirectoryArgs;
    const wanted = (query ?? "").trim().slice(0, 100);
    const found = searchDirectory(wanted);
    if (found.length === 0) {
      return toolText(
        `No built-in match for "${wanted}". Find the service's official MCP address with web_search if you have it, or ask the owner for its HTTPS address; then add it with plug_add and auth "auto".`,
      );
    }
    const intro =
      wanted === ""
        ? "MiPi's built-in directory of MCP services:"
        : `Built-in matches for "${wanted}":`;
    return toolText(
      `${intro}\n${found.map(entryText).join("\n")}\nAdd one with plug_add, named after the service, with its url and auth. For auth "secret", name a Vault header secret from vault_list (or ask for one with vault_request_secret) and pass any required header in headers.`,
    );
  },
};
