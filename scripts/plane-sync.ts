import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { references } from "./plane-references.ts";

interface Issue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: "open" | "closed";
}
interface Event {
  action: string;
  repository: { default_branch: string };
  issue?: Issue;
  pull_request?: Issue & {
    merged: boolean;
    state: "open" | "closed";
    draft: boolean;
    head: { ref: string };
    base: { ref: string };
  };
}
interface Item {
  id: string;
  sequence_id: number;
  state?: string;
  external_id?: string;
  external_source?: string;
  name?: string;
  group?: string;
}
function required(name: string) {
  const v = process.env[name];
  if (!v) throw Error("Missing " + name);
  return v;
}
function escape(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
async function request(
  url: string,
  headers: Record<string, string>,
  method = "GET",
  body?: unknown,
  allowMissing = false,
) {
  const res = await fetch(url, {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (allowMissing && res.status === 404) return undefined;
  if (!res.ok) throw Error(method + " " + new URL(url).pathname + " returned " + res.status);
  const text = await res.text();
  return text ? JSON.parse(text) : undefined;
}

export async function syncPlane(event: Event) {
  const prefix = process.env.PLANE_PROJECT_IDENTIFIER || "MIPI";
  const pr = event.pull_request;
  // Only a pull request into the default branch moves a ticket. One into mdist or another feature branch doesn't,
  // whatever it names. Checked here because the workflow file itself comes from the pull request's target branch.
  if (pr && pr.base.ref !== event.repository.default_branch) return;
  const ids = pr ? references(prefix, pr.title, pr.head.ref, pr.body ?? "") : [];
  // A newer edit can replace a queued open or close. Use the payload's state.
  if (pr && (!ids.length || (!pr.merged && (pr.draft || pr.state !== "open")))) return;
  const issue = event.issue;
  if (!pr && !issue) return;
  const project = required("PLANE_PROJECT_ID");
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(project))
    throw Error("PLANE_PROJECT_ID must be a bare UUID");
  const site = new URL(process.env.PLANE_BASE_URL || "https://plane.nuttydev.space");
  if (site.protocol !== "https:") throw Error("Plane requires HTTPS");
  const workspace =
    site.origin + "/api/v1/workspaces/" + encodeURIComponent(required("PLANE_WORKSPACE_SLUG"));
  const root = workspace + "/projects/" + project;
  const headers = {
    "X-API-Key": required("PLANE_API_KEY"),
    "CF-Access-Client-Id": required("CF_ACCESS_CLIENT_ID"),
    "CF-Access-Client-Secret": required("CF_ACCESS_CLIENT_SECRET"),
  };
  async function items(path: string): Promise<Item[]> {
    const url = new URL(root + path);
    url.searchParams.set("per_page", "100");
    const all: Item[] = [];
    const cursors = new Set<string>();
    for (;;) {
      const page = await request(url.href, headers);
      if (Array.isArray(page)) return [...all, ...page];
      if (!Array.isArray(page?.results)) throw Error("Invalid Plane list response");
      all.push(...page.results);
      if (!page.next_page_results) return all;
      if (typeof page.next_cursor !== "string" || cursors.has(page.next_cursor))
        throw Error("Invalid Plane pagination cursor");
      cursors.add(page.next_cursor);
      url.searchParams.set("cursor", page.next_cursor);
    }
  }
  let loadedStates: Item[] | undefined;
  async function states() {
    return (loadedStates ??= await items("/states/"));
  }
  async function state(name: string, group: string) {
    const available = await states();
    const found =
      available.find((s) => s.group === group && s.name?.toLowerCase() === name.toLowerCase()) ??
      (group === "started" ? undefined : available.find((s) => s.group === group)) ??
      (group === "unstarted" ? available.find((s) => s.group === "backlog") : undefined);
    if (!found && group !== "started") throw Error("Missing Plane state " + name);
    return found?.id;
  }
  const repo = required("GITHUB_REPOSITORY");
  if (pr) {
    // Merged isn't done: a staging check or further parts may be left. A merge only leaves a comment, and the ticket
    // keeps its state until somebody sets Done.
    const next = pr.merged ? undefined : await state("In Review", "started");
    if (!pr.merged && !next) return;
    for (const id of ids) {
      const item: Item | undefined = await request(
        workspace + "/work-items/" + id + "/",
        headers,
        "GET",
        undefined,
        true,
      );
      if (!item) continue;
      const path = "/work-items/" + item.id;
      if (!pr.merged) {
        const group = (await states()).find((s) => s.id === item.state)?.group;
        if (item.state !== next && group !== "completed" && group !== "cancelled")
          await request(root + path + "/", headers, "PATCH", { state: next });
      } else {
        const external_id = "github-pr-" + pr.number;
        const comments = await items(path + "/comments/");
        if (!comments.some((c) => c.external_source === "github" && c.external_id === external_id))
          await request(root + path + "/comments/", headers, "POST", {
            external_source: "github",
            external_id,
            comment_html:
              '<p>Merged in <a href="' +
              escape(pr.html_url) +
              '">' +
              escape(repo) +
              "#" +
              pr.number +
              "</a>.</p>",
          });
      }
    }
    return;
  }
  if (!issue) return;
  if (issue.state !== "open" && issue.state !== "closed") throw Error("Missing GitHub issue state");
  const eid = String(issue.number);
  const fields = {
    name: issue.title,
    description_html:
      "<p>" +
      escape(issue.body ?? "").replaceAll("\n", "<br>") +
      '</p><p><a href="' +
      escape(issue.html_url) +
      '">GitHub issue</a></p>',
  };
  let item = (await items("/work-items/?external_source=github&external_id=" + eid)).find(
    (i) => i.external_source === "github" && String(i.external_id) === eid,
  );
  // The event action can belong to an edit that replaced a queued open, close,
  // or reopen. Apply the issue's own state, and create the item if none exists.
  // An open item that is already in progress keeps that state.
  const current = item?.state;
  let next: string | undefined;
  if (issue.state === "closed") {
    next = await state("Done", "completed");
  } else if (!item || (current === undefined && event.action === "reopened")) {
    next = await state("Todo", "unstarted");
  } else if (current !== undefined) {
    const group = (await states()).find((s) => s.id === current)?.group;
    if (group === "completed" || group === "cancelled") next = await state("Todo", "unstarted");
  }
  const created = !item;
  if (item) {
    await request(root + "/work-items/" + item.id + "/", headers, "PATCH", {
      ...fields,
      ...(next === undefined ? {} : { state: next }),
    });
  } else {
    item = await request(root + "/work-items/", headers, "POST", {
      ...fields,
      external_source: "github",
      external_id: eid,
      state: next ?? (await state("Todo", "unstarted")),
    });
  }
  if (created || event.action === "opened") {
    if (!item?.sequence_id) throw Error("Missing Plane sequence ID");
    const body = "Tracked in Plane as " + prefix + "-" + item.sequence_id;
    const comments = "https://api.github.com/repos/" + repo + "/issues/" + eid + "/comments";
    const auth = { Authorization: "Bearer " + required("GITHUB_TOKEN") };
    for (let page = 1; ; page++) {
      const batch = await request(comments + "?per_page=100&page=" + page, auth);
      if (!Array.isArray(batch)) throw Error("Invalid GitHub comment list");
      if (batch.some((c) => c.user?.login === "github-actions[bot]" && c.body === body)) return;
      if (batch.length < 100) break;
    }
    await request(comments, auth, "POST", { body });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await syncPlane(JSON.parse(await readFile(required("GITHUB_EVENT_PATH"), "utf8")));
}
