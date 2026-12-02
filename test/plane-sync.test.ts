import { afterEach, expect, it, vi } from "vitest";
import { references } from "../scripts/plane-references.ts";
it("transitions only the intended project and explicit body links", () => {
  expect(
    references("ABC", "ABC-2", "abc-2-feature", "Fixes ABC-3. Related: ABC-4. Closes MIPI-5"),
  ).toEqual(["ABC-2", "ABC-3"]);
});

import { syncPlane } from "../scripts/plane-sync.ts";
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
    html_url: "https://github.com/pilppilo/MiPi/issues/42",
  },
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
  vi.stubEnv("PLANE_PROJECT_ID", "8dbf3407-0f17-42d4-a94f-47c4818dbd66");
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
        results: [
          { id: "existing", sequence_id: 94, external_id: "42", external_source: "github" },
        ],
        next_page_results: false,
      }),
    )
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json({ id: 1 }, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  await syncPlane(opened);
  expect(fetch.mock.calls[1]?.[0]).toContain("cursor=second");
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

it("ignores edits to closed pull requests", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await syncPlane({
    action: "edited",
    pull_request: {
      ...opened.issue,
      title: "MIPI-94",
      state: "closed",
      merged: false,
      draft: false,
      head: { ref: "topic" },
    },
  });
  expect(fetch).not.toHaveBeenCalled();
});
