import { afterEach, expect, it, vi } from "vitest";
import { references } from "../scripts/plane-references.ts";
import { syncPlane } from "../scripts/plane-sync.ts";

it("transitions only the intended project and explicit body links", () => {
  expect(
    references("ABC", "ABC-2", "abc-2-feature", "Fixes ABC-3. Related: ABC-4. Closes MIPI-5"),
  ).toEqual(["ABC-2", "ABC-3"]);
});

it.each([
  "Implements [MIPI-98](https://plane.example/browse/MIPI-98)",
  "Fixes: MIPI-98",
  "Closes `MIPI-98`",
  "Resolves:[MIPI-98](https://plane.example/browse/MIPI-98)",
])("recognizes an explicit reference in %s", (body) => {
  expect(references("MIPI", "Add Plane sync workflow", "topic", body)).toEqual(["MIPI-98"]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const opened = {
  action: "opened",
  issue: {
    number: 42,
    title: "Example",
    body: null,
    state: "open" as const,
    html_url: "https://github.com/pilppilo/MiPi/issues/42",
  },
};
const projectId = "8dbf3407-0f17-42d4-a94f-47c4818dbd66";
const workspace = "https://plane.example/api/v1/workspaces/test";
const project = workspace + "/projects/" + projectId;
const item = { id: "existing", sequence_id: 94, external_id: "42", external_source: "github" };
const itemUrl = project + "/work-items/existing/";
const states = [
  { id: "progress", name: "In Progress", group: "started" },
  { id: "review", name: "In Review", group: "started" },
  { id: "other-completed", name: "Complete", group: "completed" },
  { id: "done", name: "Done", group: "completed" },
  { id: "cancelled", name: "Cancelled", group: "cancelled" },
  { id: "duplicate", name: "Duplicate", group: "cancelled" },
  { id: "other-unstarted", name: "Next", group: "unstarted" },
  { id: "todo", name: "Todo", group: "unstarted" },
];
const pullRequest = {
  number: 75,
  html_url: "https://github.com/pilppilo/MiPi/pull/75",
  title: "Add Plane sync workflow",
  body: "Implements [MIPI-98](https://plane.example/browse/MIPI-98).",
  state: "open" as const,
  merged: false,
  draft: false,
  head: { ref: "topic" },
};

function configure() {
  for (const name of [
    "PLANE_WORKSPACE_SLUG",
    "PLANE_API_KEY",
    "CF_ACCESS_CLIENT_ID",
    "CF_ACCESS_CLIENT_SECRET",
    "GITHUB_TOKEN",
  ])
    vi.stubEnv(name, "test");
  vi.stubEnv("PLANE_BASE_URL", "https://plane.example");
  vi.stubEnv("PLANE_PROJECT_ID", projectId);
  vi.stubEnv("PLANE_PROJECT_IDENTIFIER", "MIPI");
  vi.stubEnv("GITHUB_REPOSITORY", "pilppilo/MiPi");
}
it("recovers the backlink for an existing item on a later page", async () => {
  configure();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ results: [], next_page_results: true, next_cursor: "second" }),
    )
    .mockResolvedValueOnce(
      Response.json({
        results: [item],
        next_page_results: false,
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json({ id: 1 }, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  await syncPlane(opened);
  expect(fetch.mock.calls[1]?.[0]).toContain("cursor=second");
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    itemUrl,
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({
        name: "Example",
        description_html:
          '<p></p><p><a href="https://github.com/pilppilo/MiPi/issues/42">GitHub issue</a></p>',
      }),
    }),
  );
  expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toMatchObject([
    [
      "https://api.github.com/repos/pilppilo/MiPi/issues/42/comments",
      { body: JSON.stringify({ body: "Tracked in Plane as MIPI-94" }) },
    ],
  ]);
});
it("surfaces a lookup error before attempting an issue create", async () => {
  configure();
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  await expect(syncPlane(opened)).rejects.toThrow("503");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["opened", "ready_for_review", "edited"])(
  "moves an open, non-draft pull request's item to In Review on %s",
  async (action) => {
    configure();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(states))
      .mockResolvedValueOnce(Response.json(item))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);

    await syncPlane({ action, pull_request: pullRequest });

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      workspace + "/work-items/MIPI-98/",
      expect.objectContaining({ method: "GET" }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      itemUrl,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ state: "review" }),
      }),
    );
  },
);

it.each(["done", "other-completed", "review"])(
  "leaves a Plane item in %s when an open pull request is edited",
  async (state) => {
    configure();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(states))
      .mockResolvedValueOnce(Response.json({ ...item, state }));
    vi.stubGlobal("fetch", fetch);

    await syncPlane({ action: "edited", pull_request: pullRequest });

    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "GET"]);
  },
);

it.each([
  { label: "opened as a draft", action: "opened", changes: { draft: true } },
  { label: "closed without merging", action: "closed", changes: { state: "closed" as const } },
  { label: "edited after closing", action: "edited", changes: { state: "closed" as const } },
])("skips a pull request $label", async ({ action, changes }) => {
  configure();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);

  await syncPlane({ action, pull_request: { ...pullRequest, ...changes, title: "MIPI-98" } });

  expect(fetch).not.toHaveBeenCalled();
});

it("moves a merged pull request to Done when an edit replaces the close", async () => {
  configure();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(states))
    .mockResolvedValueOnce(Response.json(item))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(
      Response.json(
        {
          external_source: "github",
          external_id: "github-pr-75",
          comment_html:
            '<p>Merged in <a href="https://github.com/pilppilo/MiPi/pull/75">pilppilo/MiPi#75</a>.</p>',
        },
        { status: 201 },
      ),
    );
  vi.stubGlobal("fetch", fetch);

  await syncPlane({
    action: "edited",
    pull_request: { ...pullRequest, merged: true, state: "closed" },
  });

  expect(fetch).toHaveBeenNthCalledWith(
    3,
    itemUrl,
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ state: "done" }),
    }),
  );
  expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});

it("moves a merged pull request's item to Done and adds its comment once", async () => {
  configure();
  const commentsUrl = itemUrl + "comments/";
  const comment = {
    external_source: "github",
    external_id: "github-pr-75",
    comment_html:
      '<p>Merged in <a href="https://github.com/pilppilo/MiPi/pull/75">pilppilo/MiPi#75</a>.</p>',
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(states))
    .mockResolvedValueOnce(Response.json(item))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json(comment, { status: 201 }))
    .mockResolvedValueOnce(Response.json(states))
    .mockResolvedValueOnce(Response.json(item))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json([comment]));
  vi.stubGlobal("fetch", fetch);
  const event = {
    action: "closed",
    pull_request: { ...pullRequest, merged: true, state: "closed" as const },
  };

  await syncPlane(event);
  await syncPlane(event);

  expect(fetch.mock.calls.filter(([, init]) => init.method === "PATCH")).toMatchObject([
    [itemUrl, { body: JSON.stringify({ state: "done" }) }],
    [itemUrl, { body: JSON.stringify({ state: "done" }) }],
  ]);
  expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toMatchObject([
    [commentsUrl, { body: JSON.stringify(comment) }],
  ]);
});

it.each([
  { action: "edited", issueState: "open" as const, planeState: undefined, statePatch: {} },
  {
    action: "closed",
    issueState: "closed" as const,
    planeState: undefined,
    statePatch: { state: "done" },
  },
  ...["done", "other-completed", "cancelled", "duplicate", undefined].map((planeState) => ({
    action: "reopened" as const,
    issueState: "open" as const,
    planeState,
    statePatch: { state: "todo" },
  })),
  { action: "reopened", issueState: "open" as const, planeState: "progress", statePatch: {} },
])(
  "reconciles the title and body when a GitHub issue is $action and the Plane state is $planeState",
  async ({ action, issueState, planeState, statePatch }) => {
    configure();
    const found = planeState === undefined ? item : { ...item, state: planeState };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json([found]));
    const loadsStates = action !== "edited" || planeState !== undefined;
    if (loadsStates) fetch.mockResolvedValueOnce(Response.json(states));
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);

    await syncPlane({
      action,
      issue: {
        ...opened.issue,
        state: issueState,
        title: "Updated issue",
        body: 'Edited <tag> & "quoted"\nSecond line',
      },
    });

    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(
      loadsStates ? ["GET", "GET", "PATCH"] : ["GET", "PATCH"],
    );
    expect(fetch).toHaveBeenLastCalledWith(
      itemUrl,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          name: "Updated issue",
          description_html:
            '<p>Edited &lt;tag&gt; &amp; &quot;quoted&quot;<br>Second line</p><p><a href="https://github.com/pilppilo/MiPi/issues/42">GitHub issue</a></p>',
          ...statePatch,
        }),
      }),
    );
  },
);

it("creates a Done item when an edit replaces a skipped open and close", async () => {
  configure();
  const created = { id: "created", sequence_id: 94 };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json(states))
    .mockResolvedValueOnce(Response.json(created, { status: 201 }))
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json({ id: 1 }, { status: 201 }));
  vi.stubGlobal("fetch", fetch);

  await syncPlane({
    action: "edited",
    issue: { ...opened.issue, state: "closed" },
  });

  expect(fetch).toHaveBeenNthCalledWith(
    3,
    project + "/work-items/",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        name: "Example",
        description_html:
          '<p></p><p><a href="https://github.com/pilppilo/MiPi/issues/42">GitHub issue</a></p>',
        external_source: "github",
        external_id: "42",
        state: "done",
      }),
    }),
  );
  expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toMatchObject([
    [project + "/work-items/", expect.objectContaining({ method: "POST" })],
    [
      "https://api.github.com/repos/pilppilo/MiPi/issues/42/comments",
      { body: JSON.stringify({ body: "Tracked in Plane as MIPI-94" }) },
    ],
  ]);
});

it("moves a Done item back to Todo when an edit replaces a skipped reopen", async () => {
  configure();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json([{ ...item, state: "done" }]))
    .mockResolvedValueOnce(Response.json(states))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);

  await syncPlane({ action: "edited", issue: opened.issue });

  expect(fetch).toHaveBeenLastCalledWith(
    itemUrl,
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({
        name: "Example",
        description_html:
          '<p></p><p><a href="https://github.com/pilppilo/MiPi/issues/42">GitHub issue</a></p>',
        state: "todo",
      }),
    }),
  );
});
