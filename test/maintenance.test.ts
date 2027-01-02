import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import type { AdminStatus } from "../src/agent/agent-do.ts";
import { CONVERSATION_KINDS_VERSION } from "../src/agent/guard.ts";
import {
  exportPage,
  isStaleExport,
  STALE_EXPORT_MS,
  readSchema,
  restoreRows,
  restoreSchema,
  rowCounts,
  type ExportHeader,
  type ExportPage,
  type ExportRow,
} from "../src/agent/maintenance.ts";
import { SUPPORTED_SCHEMA_VERSION } from "../src/agent/pi/storage.ts";
import { DIAG_TABLE } from "../src/agent/diag.ts";
import { createHarnessOptions } from "../src/agent/composition.ts";
import worker from "../src/worker/index.ts";
import type { DailyCapsChange } from "../src/protocol.ts";
import { MIPI_VERSION, PI_DURABLE_VERSION } from "../src/version.ts";
import type { Fixture } from "./fixture-capture.test.ts";
import { withSpikeToken } from "./spike.ts";

const ADMIN = "test-admin-token";
const base = "https://example.com";

/** The Worker, pointed at its own owner object so tests don't share state. */
const forOwner = (owner: string) => {
  const ownerEnv = { ...env, MIPI_OWNER: owner } as Env;
  const call = async <T>(method: string, path: string, payload?: unknown): Promise<T> => {
    const response = await worker.fetch(
      new Request(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      }),
      ownerEnv,
    );
    const result = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${result.error}`);
    return result;
  };
  return { ownerEnv, call, stub: env.AGENT.getByName(owner) };
};

/** Writes conversation history through a separate harness beside the live agent, then evicts it. */
async function seed(owner: string, content: string, withImages = false): Promise<void> {
  const stub = env.AGENT.getByName(owner);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.blockConcurrencyWhile(async () => {});
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage([fauxText(`Answer to ${content}`)])]);
    const models = createModels();
    models.setProvider(faux.provider);
    const storage = await openDurableObjectSqliteStorage(state.storage);
    const harness = await Harness.open(
      storage,
      { models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    try {
      const root = await harness.root(BACKGROUND_CONTEXT, {
        agent: { model: { provider: "faux", modelId: "faux-1" }, tools: [] },
      });
      await (
        await root.submit(
          {
            type: "input",
            content: withImages
              ? [
                  { type: "text", text: content },
                  ...["A", "B", "C"].map((c) => ({
                    type: "image" as const,
                    mimeType: "image/png",
                    data: c.repeat(1024 * 1024),
                  })),
                ]
              : content,
          },
          BACKGROUND_CONTEXT,
        )
      ).wait(BACKGROUND_CONTEXT);
      await harness.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
}

async function exportAll(call: ReturnType<typeof forOwner>["call"]) {
  const header = await call<ExportHeader>("POST", "/api/admin/export/begin");
  const rows: ExportRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await call<ExportPage>(
      "GET",
      `/api/admin/export/page${cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
    );
    rows.push(...page.rows);
    cursor = page.next === undefined ? undefined : JSON.stringify(page.next);
  } while (cursor !== undefined);
  const { consistent } = await call<{ consistent: boolean }>("POST", "/api/admin/export/end");
  return { header, rows, consistent };
}

const countsOf = (rows: readonly ExportRow[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const { table } of rows) counts[table] = (counts[table] ?? 0) + 1;
  return counts;
};

async function userTexts(owner: string): Promise<string[]> {
  return runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) =>
    state.storage.sql
      .exec<{ record: string }>("SELECT record FROM entries")
      .toArray()
      .map(({ record }) => record)
      .filter((record) => record.includes('"role":"user"')),
  );
}

describe("admin routes", () => {
  it("need ADMIN_TOKEN, and health shows versions only to it", async () => {
    const { ownerEnv } = forOwner("admin-auth");
    for (const authorization of [undefined, "Bearer wrong", `Bearer ${ADMIN}x`]) {
      const response = await worker.fetch(
        new Request(`${base}/api/admin/status`, {
          headers: authorization === undefined ? {} : { Authorization: authorization },
        }),
        ownerEnv,
      );
      expect(response.status).toBe(401);
    }
    const unconfigured = await worker.fetch(
      new Request(`${base}/api/admin/status`, { headers: { Authorization: "Bearer " } }),
      { ...ownerEnv, ADMIN_TOKEN: "" } as Env,
    );
    expect(unconfigured.status).toBe(401);

    const publicHealth = await worker.fetch(new Request(`${base}/api/health`), ownerEnv);
    expect(await publicHealth.json()).toEqual({ ok: true });
    const adminHealth = await worker.fetch(
      new Request(`${base}/api/health`, { headers: { Authorization: `Bearer ${ADMIN}` } }),
      ownerEnv,
    );
    expect(await adminHealth.json()).toEqual({
      ok: true,
      version: MIPI_VERSION,
      piDurable: PI_DURABLE_VERSION,
      storageSchema: SUPPORTED_SCHEMA_VERSION,
      env: "production",
    });
  });
});

describe("export and restore", () => {
  it("begins an export on a cold start, as a deploy's backup does", async () => {
    // MiPi's own composition, so its conversations carry MiPi's documents: reading one while the agent opened (the
    // memory pass's first look, M8) held up an export beginning then, until the object was reset.
    const owner = "export-cold-start";
    const { call, stub } = forOwner(owner);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const faux = fauxProvider();
      faux.setResponses([fauxAssistantMessage([fauxText("Hi.")])]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harness = await Harness.open(
        await openDurableObjectSqliteStorage(state.storage),
        createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
        BACKGROUND_CONTEXT,
      );
      try {
        const conversation = await harness.createConversation(
          { ownership: { kind: "ownerless" } },
          BACKGROUND_CONTEXT,
        );
        await (
          await conversation.submit({ type: "input", content: "hello" }, BACKGROUND_CONTEXT)
        ).wait(BACKGROUND_CONTEXT);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    });
    await evictDurableObject(stub);
    // The first request to the cold object begins the export, with nothing before it to finish opening.
    expect((await exportAll(call)).consistent).toBe(true);
  }, 20_000);

  it("begins an export on a cold start while a reminder comes due", async () => {
    // A repeat whose time passed while the object slept runs as the agent opens. The export closes the agent before
    // it takes the object: closed inside `blockConcurrencyWhile`, `harness.close()` waited for that run, which waited on
    // the input gate the export held, until the object was reset.
    const owner = "export-cold-reminder";
    const { call, stub } = forOwner(owner);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const faux = fauxProvider();
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("schedule", { instruction: "Stretch", when: "every weekday 8:00" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Every weekday at 8.")]),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harness = await Harness.open(
        await openDurableObjectSqliteStorage(state.storage),
        {
          ...createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
          // Long ago, so the reminder's next time has passed by the time the object opens again.
          now: () => Date.UTC(2026, 0, 5, 23, 0),
        },
        BACKGROUND_CONTEXT,
      );
      try {
        const conversation = await harness.createConversation(
          { ownership: { kind: "ownerless" } },
          BACKGROUND_CONTEXT,
        );
        await (
          await conversation.submit(
            { type: "input", content: "Remind me to stretch every weekday at 8" },
            BACKGROUND_CONTEXT,
          )
        ).wait(BACKGROUND_CONTEXT);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    });
    await evictDurableObject(stub);
    expect((await exportAll(call)).consistent).toBe(true);
  }, 20_000);

  it("round-trips a 3 MiB inline image group through paged JSON export and restore", async () => {
    const owner = "photo-roundtrip";
    const { call } = forOwner(owner);
    await seed(owner, "image group", true);
    const first = await exportAll(call);
    expect(first.consistent).toBe(true);
    const entries = JSON.stringify(first.rows.filter((r) => r.table === "entries"));
    expect(entries.length).toBeGreaterThan(3 * 1024 * 1024);
    await call("POST", "/api/admin/restore/begin", { header: first.header, confirm: MIPI_VERSION });
    for (const row of first.rows) await call("POST", "/api/admin/restore/rows", { rows: [row] });
    await call("POST", "/api/admin/restore/end", { rows: countsOf(first.rows) });
    const second = await exportAll(call);
    expect(JSON.stringify(second.rows.filter((r) => r.table === "entries")) === entries).toBe(true);
  }, 20000);
  it("round-trips the agent's data and reopens it", async () => {
    const owner = "round-trip";
    const { call, ownerEnv } = forOwner(owner);
    await seed(owner, "Remember the blue door");
    const before = await call<AdminStatus>("GET", "/api/admin/status");
    expect(before.state).toEqual({ kind: "open" });
    expect(before.meta.app_version).toBe(MIPI_VERSION);

    const exported = await exportAll(call);
    expect(exported.consistent).toBe(true);
    expect(exported.header.meta.app_version).toBe(MIPI_VERSION);
    expect(exported.header.schema.some(({ name }) => name.startsWith("_cf_"))).toBe(false);
    // A table with no rows (the vault's, before anything is saved) has no rows to count in the export.
    expect(countsOf(exported.rows)).toEqual(
      Object.fromEntries(Object.entries(before.rows).filter(([, count]) => count > 0)),
    );

    // Something written after the export is gone after the restore.
    await seed(owner, "A later message");
    expect((await userTexts(owner)).length).toBe(2);

    await expect(
      call("POST", "/api/admin/restore/begin", { header: exported.header, confirm: "wrong" }),
    ).rejects.toThrow(/Confirm the restore/);
    await call("POST", "/api/admin/restore/begin", {
      header: exported.header,
      confirm: MIPI_VERSION,
    });
    // Doors are closed while it runs.
    const during = await worker.fetch(
      withSpikeToken(`${base}/api/sessions/${owner}`, { headers: { Upgrade: "websocket" } }),
      ownerEnv,
    );
    expect(during.status).toBe(503);
    await during.body?.cancel();

    for (let index = 0; index < exported.rows.length; index += 7) {
      await call("POST", "/api/admin/restore/rows", {
        rows: exported.rows.slice(index, index + 7),
      });
    }
    const after = await call<AdminStatus>("POST", "/api/admin/restore/end", {
      rows: countsOf(exported.rows),
    });
    expect(after.state).toEqual({ kind: "open" });
    expect(after.rows).toEqual(before.rows);
    expect(after.meta.restoring).toBeUndefined();

    const texts = await userTexts(owner);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("Remember the blue door");

    // And it works: a WebSocket opens again.
    const socket = await worker.fetch(
      withSpikeToken(`${base}/api/sessions/${owner}`, { headers: { Upgrade: "websocket" } }),
      ownerEnv,
    );
    expect(socket.status).toBe(101);
    socket.webSocket!.accept();
    socket.webSocket!.close(1000, "done");
  });

  it("brings the owner's daily caps back with a backup, a spend cap turned off included (MIPI-180)", async () => {
    const owner = "restore-caps";
    const { call, ownerEnv } = forOwner(owner);
    /** Changes the caps as Settings → Usage does. */
    const change = async (caps: DailyCapsChange) => {
      const response = await worker.fetch(
        withSpikeToken(`${base}/api/sessions/${owner}`, { headers: { Upgrade: "websocket" } }),
        ownerEnv,
      );
      const socket = response.webSocket!;
      const answered = new Promise<{ ok: boolean }>((resolve) => {
        socket.addEventListener("message", ({ data }) => {
          const frame = JSON.parse(String(data)) as { requestId?: string; ok: boolean };
          if (frame.requestId === "caps") resolve(frame);
        });
      });
      socket.accept();
      socket.send(JSON.stringify({ type: "usage.caps.update", requestId: "caps", ...caps }));
      expect((await answered).ok).toBe(true);
      socket.close(1000, "done");
    };
    const usage = async () => (await call<AdminStatus>("GET", "/api/admin/status")).usage;
    await seed(owner, "hello");
    await change({ dailyRunCap: { kind: "value", value: 7 }, dailySpendCap: { kind: "off" } });
    const exported = await exportAll(call);
    await change({ dailyRunCap: { kind: "default" }, dailySpendCap: { kind: "default" } });
    expect(await usage()).toMatchObject({ cap: 1, runs: { cap: 100 } });

    await call("POST", "/api/admin/restore/begin", {
      header: exported.header,
      confirm: MIPI_VERSION,
    });
    await call("POST", "/api/admin/restore/rows", { rows: exported.rows });
    await call("POST", "/api/admin/restore/end", { rows: countsOf(exported.rows) });
    const restored = await usage();
    expect(restored).toMatchObject({ capCustom: true, runs: { cap: 7, custom: true } });
    // Off, not the lane's $1 that every start applies.
    expect(restored?.cap).toBeUndefined();
  });

  it("reopens after exports and a restore with each wake source registered once", async () => {
    // A source registered twice throws (`WakeSources.register`), so a reopen that added them again would stay closed.
    const owner = "reopen-sources";
    const { call } = forOwner(owner);
    await seed(owner, "hello");
    let exported = await exportAll(call);
    exported = await exportAll(call);
    expect(exported.consistent).toBe(true);
    expect((await call<AdminStatus>("GET", "/api/admin/status")).state).toEqual({ kind: "open" });
    await call("POST", "/api/admin/restore/begin", {
      header: exported.header,
      confirm: MIPI_VERSION,
    });
    await call("POST", "/api/admin/restore/rows", { rows: exported.rows });
    const after = await call<AdminStatus>("POST", "/api/admin/restore/end", {
      rows: countsOf(exported.rows),
    });
    expect(after.state).toEqual({ kind: "open" });
    // The admin status names the extensions in use, and replaced none (COD-209).
    expect(after.extensions).toEqual({
      active: [
        "bitwarden",
        "browser",
        "cloudflare-sandbox",
        "computers",
        "history-search",
        "opencode-go",
        "plans",
        "plugs",
        "reminders",
        "status",
        "vault",
        "web-fetch",
        "web-search",
        "memory",
      ],
      replaced: [],
    });
    // And the alarm still runs every source without a failure.
    await runDurableObjectAlarm(env.AGENT.getByName(owner));
    expect((await call<AdminStatus>("GET", "/api/admin/status")).state).toEqual({ kind: "open" });
  });

  it("fails an export that something wrote during", async () => {
    const owner = "export-write";
    const { call } = forOwner(owner);
    await seed(owner, "hello");
    await call("POST", "/api/admin/export/begin");
    await runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) => {
      state.storage.sql.exec("CREATE TABLE stray (x)");
    });
    const { consistent } = await call<{ consistent: boolean }>("POST", "/api/admin/export/end");
    expect(consistent).toBe(false);
    expect((await call<AdminStatus>("GET", "/api/admin/status")).state).toEqual({ kind: "open" });
  });

  it("refuses a restore whose rows don't match the export, and stays closed", async () => {
    const owner = "restore-short";
    const { call, stub } = forOwner(owner);
    await seed(owner, "hello");
    const exported = await exportAll(call);
    await call("POST", "/api/admin/restore/begin", {
      header: exported.header,
      confirm: MIPI_VERSION,
    });
    await call("POST", "/api/admin/restore/rows", { rows: exported.rows.slice(0, 3) });
    await expect(
      call("POST", "/api/admin/restore/end", { rows: countsOf(exported.rows) }),
    ).rejects.toThrow(/don't match the export/);

    // A restart mid-restore stays in maintenance: neither an alarm nor a socket opens partial data.
    await evictDurableObject(stub);
    await runDurableObjectAlarm(stub);
    const status = await call<AdminStatus>("GET", "/api/admin/status");
    expect(status.state).toEqual({ kind: "maintenance", mode: "restore" });
    expect(status.meta.restoring).toBe("1");
  });
});

describe("diagnostic log in export and restore", () => {
  const diagEvents = (owner: string) =>
    runInDurableObject(env.AGENT.getByName(owner), (instance) => instance.diagEvents());
  const diagObjects = (owner: string) =>
    runInDurableObject(env.AGENT.getByName(owner), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE tbl_name = ? ORDER BY name",
          DIAG_TABLE,
        )
        .toArray()
        .map(({ name }) => name),
    );

  it("leaves the diagnostic table and its indexes out of exports, counts and restores", async () => {
    const owner = "diag-export";
    const { call } = forOwner(owner);
    await seed(owner, "hello");
    expect(await diagObjects(owner)).toEqual([
      DIAG_TABLE,
      `${DIAG_TABLE}_level`,
      `${DIAG_TABLE}_source`,
    ]);
    const before = await call<AdminStatus>("GET", "/api/admin/status");
    expect(before.rows).not.toHaveProperty(DIAG_TABLE);

    const exported = await exportAll(call);
    expect(exported.consistent).toBe(true);
    expect(
      exported.header.schema.filter(
        ({ name, table }) => name.startsWith(DIAG_TABLE) || table === DIAG_TABLE,
      ),
    ).toEqual([]);
    expect(exported.rows.some(({ table }) => table === DIAG_TABLE)).toBe(false);
    // Both ends of the export are recorded, outside the fingerprint.
    const kinds = (await diagEvents(owner)).map(({ kind }) => kind);
    expect(kinds.indexOf("maintenance.export_begin")).toBeGreaterThanOrEqual(0);
    expect(kinds.lastIndexOf("maintenance.export_end")).toBeGreaterThan(
      kinds.lastIndexOf("maintenance.export_begin"),
    );

    await call("POST", "/api/admin/restore/begin", {
      header: exported.header,
      confirm: MIPI_VERSION,
    });
    await call("POST", "/api/admin/restore/rows", { rows: exported.rows });
    const after = await call<AdminStatus>("POST", "/api/admin/restore/end", {
      rows: countsOf(exported.rows),
    });
    expect(after.state).toEqual({ kind: "open" });
    expect(after.rows).toEqual(before.rows);
    // The restore starts the log afresh: the earlier events are gone, and the reopen is the first.
    const restored = await diagEvents(owner);
    // The vault opens with the lane key just before the agent does (COD-255).
    expect(restored.map(({ kind }) => kind)).toEqual(["vault.open", "startup.open"]);
    expect(await diagObjects(owner)).toHaveLength(3);
  });

  it("restores an older build's export that copied the diagnostic table", async () => {
    const owner = "diag-older-export";
    const { call } = forOwner(owner);
    await seed(owner, "hello");
    const exported = await exportAll(call);
    // As a build before COD-234 would export it, after a rollback: the log's table, index and rows included.
    const header: ExportHeader = {
      ...exported.header,
      schema: [
        ...exported.header.schema,
        {
          type: "table",
          name: DIAG_TABLE,
          table: DIAG_TABLE,
          sql: `CREATE TABLE ${DIAG_TABLE} (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, level TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL, summary TEXT NOT NULL, req_id TEXT, conv_id INTEGER, task_id TEXT, duration_ms INTEGER, detail TEXT)`,
        },
        {
          type: "index",
          name: `${DIAG_TABLE}_level`,
          table: DIAG_TABLE,
          sql: `CREATE INDEX ${DIAG_TABLE}_level ON ${DIAG_TABLE} (level, id)`,
        },
      ],
    };
    const rows: ExportRow[] = [
      ...exported.rows,
      {
        table: DIAG_TABLE,
        rowid: 1,
        values: {
          id: 1,
          ts: 1,
          level: "info",
          source: "do",
          kind: "old",
          outcome: "ok",
          summary: "old",
        },
      },
    ];
    await call("POST", "/api/admin/restore/begin", { header, confirm: MIPI_VERSION });
    await call("POST", "/api/admin/restore/rows", { rows });
    const after = await call<AdminStatus>("POST", "/api/admin/restore/end", {
      rows: countsOf(rows),
    });
    expect(after.state).toEqual({ kind: "open" });
    expect((await diagEvents(owner)).map(({ kind }) => kind)).toEqual([
      "vault.open",
      "startup.open",
    ]);
  });

  it("reads and records nothing that breaks an export's consistency", async () => {
    const owner = "diag-during-export";
    const { call, stub } = forOwner(owner);
    await seed(owner, "hello");
    await call("POST", "/api/admin/export/begin");
    const during = await diagEvents(owner);
    // An alarm and the admin status during the export write nothing.
    await runDurableObjectAlarm(stub);
    await call<AdminStatus>("GET", "/api/admin/status");
    expect(await diagEvents(owner)).toEqual(during);
    const { consistent } = await call<{ consistent: boolean }>("POST", "/api/admin/export/end");
    expect(consistent).toBe(true);
    expect((await diagEvents(owner)).at(-1)).toMatchObject({
      kind: "maintenance.export_end",
      outcome: "ok",
      detail: { consistent: true },
    });
  });

  it("doesn't store an event while maintenance runs", async () => {
    const owner = "diag-maintenance-start";
    const { call, stub } = forOwner(owner);
    await seed(owner, "hello");
    await call("POST", "/api/admin/export/begin");
    const during = await diagEvents(owner);
    // Restarted mid-export: it starts in maintenance, and that start is logged to the console, not stored.
    await evictDurableObject(stub);
    expect((await call<AdminStatus>("GET", "/api/admin/status")).state.kind).toBe("maintenance");
    expect(await diagEvents(owner)).toEqual(during);
    // The restart lost the fingerprint, so the export can't be trusted, and the log says so.
    const { consistent } = await call<{ consistent: boolean }>("POST", "/api/admin/export/end");
    expect(consistent).toBe(false);
    expect((await diagEvents(owner)).at(-1)).toMatchObject({
      kind: "maintenance.export_end",
      level: "warn",
      outcome: "fault",
    });
  });
});

describe("abandoned maintenance", () => {
  const backdate = (owner: string, ms: number) =>
    runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE app_meta SET value = ? WHERE key = 'maintenance_started_at'",
        String(Date.now() - ms),
      );
    });

  const staleEvents = async (owner: string) =>
    (
      await runInDurableObject(env.AGENT.getByName(owner), (instance) => instance.diagEvents())
    ).filter(({ kind }) => kind === "maintenance.stale_export" || kind === "startup.open");

  it("opens again after an export whose script died, once the flag is 10 minutes old", async () => {
    const owner = "export-abandoned";
    const { call, stub } = forOwner(owner);
    await seed(owner, "hello");
    await call("POST", "/api/admin/export/begin");

    // Restarted, but the export is recent: it may still be running, so the agent stays closed.
    await evictDurableObject(stub);
    expect((await call<AdminStatus>("GET", "/api/admin/status")).state).toEqual({
      kind: "maintenance",
      mode: "export",
    });

    await backdate(owner, STALE_EXPORT_MS);
    await evictDurableObject(stub);
    const status = await call<AdminStatus>("GET", "/api/admin/status");
    expect(status.state).toEqual({ kind: "open" });
    expect(status.meta.maintenance).toBeUndefined();
    expect(status.meta.maintenance_started_at).toBeUndefined();
    // Recorded with when the export began (read before the flag is cleared), then the reopen.
    const events = await staleEvents(owner);
    expect(events.slice(-2).map(({ kind }) => kind)).toEqual([
      "maintenance.stale_export",
      "startup.open",
    ]);
    expect(events.at(-2)!.detail).toEqual({ startedAt: expect.any(Number) });
    expect(Date.now() - (events.at(-2)!.detail!.startedAt as number)).toBeGreaterThanOrEqual(
      STALE_EXPORT_MS,
    );
  });

  it("opens again on the next request when the object stayed in memory", async () => {
    const owner = "export-abandoned-live";
    const { call, ownerEnv } = forOwner(owner);
    await seed(owner, "hello");
    await call("POST", "/api/admin/export/begin");
    await backdate(owner, STALE_EXPORT_MS + 1_000);

    const socket = await worker.fetch(
      withSpikeToken(`${base}/api/sessions/${owner}`, { headers: { Upgrade: "websocket" } }),
      ownerEnv,
    );
    expect(socket.status).toBe(101);
    socket.webSocket!.accept();
    socket.webSocket!.close(1000, "done");
    // Still in memory, so it was in maintenance when it noticed: both events are stored all the same.
    const events = await staleEvents(owner);
    expect(events.slice(-2).map(({ kind }) => kind)).toEqual([
      "maintenance.stale_export",
      "startup.open",
    ]);
    expect(events.at(-2)!.detail).toEqual({ startedAt: expect.any(Number) });
    // A new export starts normally afterwards.
    expect((await exportAll(call)).consistent).toBe(true);
  });

  it("never opens a restore, however old", async () => {
    const owner = "restore-abandoned";
    const { call, stub } = forOwner(owner);
    await seed(owner, "hello");
    const exported = await exportAll(call);
    await call("POST", "/api/admin/restore/begin", {
      header: exported.header,
      confirm: MIPI_VERSION,
    });
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO app_meta (key, value) VALUES ('maintenance_started_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        String(Date.now() - 24 * 60 * 60_000),
      );
    });
    await evictDurableObject(stub);
    expect((await call<AdminStatus>("GET", "/api/admin/status")).state).toEqual({
      kind: "maintenance",
      mode: "restore",
    });
    expect(isStaleExport({ maintenance: "export", restoring: "1" }, Date.now())).toBe(false);
  });
});

describe("export preconditions", () => {
  it("refuses a table without a rowid before closing the agent", async () => {
    const owner = "export-without-rowid";
    const { call, stub } = forOwner(owner);
    await seed(owner, "hello");
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("CREATE TABLE keyed (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID");
    });
    await expect(call("POST", "/api/admin/export/begin")).rejects.toThrow(
      /WITHOUT ROWID table\(s\) keyed/,
    );
    expect((await call<AdminStatus>("GET", "/api/admin/status")).state).toEqual({ kind: "open" });
  });
});

describe("Pi Durable SQLite migration", () => {
  const [legacy] = Object.values(
    import.meta.glob<Fixture>("./fixtures/db/0.1.0-beta.1.json", {
      eager: true,
      import: "default",
    }),
  );

  it.each([
    { table: "tasks", column: "kind", poison: "\uD800" },
    { table: "submissions", column: "request_id", poison: "\u0000" },
    { table: "documents", column: "key_value", poison: "\uD800" },
  ])(
    "refuses an invalid $column in $table without changing schema-2 rows",
    async ({ table, column, poison }) => {
      const { call, stub } = forOwner(`migration-invalid-${table}`);
      await call("POST", "/api/admin/restore/begin", {
        header: legacy.header,
        confirm: legacy.header.meta.app_version,
      });
      await runInDurableObject(stub, async (_instance, state) => {
        const sql = state.storage.sql;
        restoreRows(sql, legacy.header.schema, legacy.rows);
        const validReminder = () =>
          sql.exec("SELECT kind FROM tasks WHERE kind = ?", JSON.stringify("app.reminder")).one();
        const version = () => sql.exec("SELECT version FROM durable_schema").one();
        const before = validReminder();
        // Corrupt a row other than the known-good reminder so it can reveal a partial migration.
        const { id } = sql
          .exec<{ id: number }>(
            `SELECT id FROM ${table} WHERE ${column} != ? ORDER BY id LIMIT 1`,
            JSON.stringify("app.reminder"),
          )
          .one();
        const encoded = JSON.stringify(poison);
        const poisonedRow = () => sql.exec(`SELECT ${column} FROM ${table} WHERE id = ?`, id).one();
        sql.exec(`UPDATE ${table} SET ${column} = ? WHERE id = ?`, encoded, id);
        expect(version()).toEqual({ version: 2 });
        expect(poisonedRow()).toEqual({ [column]: encoded });

        await expect(openDurableObjectSqliteStorage(state.storage)).rejects.toThrow(
          /an indexed string holds a lone surrogate or NUL/,
        );

        expect(version()).toEqual({ version: 2 });
        expect(validReminder()).toEqual(before);
        expect(poisonedRow()).toEqual({ [column]: encoded });
      });
    },
  );
});

describe("startup guard", () => {
  const refusedAfter = async (owner: string, tamper: (sql: SqlStorage) => void) => {
    const { call, ownerEnv, stub } = forOwner(owner);
    await seed(owner, "hello");
    await runInDurableObject(stub, async (_instance, state) => tamper(state.storage.sql));
    await evictDurableObject(stub);

    const socket = await worker.fetch(
      withSpikeToken(`${base}/api/sessions/${owner}`, { headers: { Upgrade: "websocket" } }),
      ownerEnv,
    );
    expect(socket.status).toBe(503);
    const body = (await socket.json()) as { reason: string };
    // An alarm doesn't open it either.
    await runDurableObjectAlarm(stub);
    const status = await call<AdminStatus>("GET", "/api/admin/status");
    expect(status.state.kind).toBe("refused");
    return { body, call };
  };

  it("refuses a newer storage schema", async () => {
    const { body, call } = await refusedAfter("guard-schema", (sql) =>
      sql.exec("UPDATE durable_schema SET version = version + 1 WHERE singleton = 1"),
    );
    expect(body.reason).toMatch(
      new RegExp(
        `schema ${SUPPORTED_SCHEMA_VERSION + 1} is newer than this build's ${SUPPORTED_SCHEMA_VERSION}`,
      ),
    );
    expect(body.reason).toContain(`this build is ${MIPI_VERSION}`);
    const exported = await exportAll(call);
    expect(exported.consistent).toBe(true);
    expect(exported.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "durable_schema",
          values: expect.objectContaining({ version: SUPPORTED_SCHEMA_VERSION + 1 }),
        }),
      ]),
    );
  });

  it("refuses conversation kinds newer than this build's, or unreadable (MIPI-136)", async () => {
    // What this build writes, it opens again.
    const { call: fine } = forOwner("guard-kinds-ok");
    await seed("guard-kinds-ok", "hello");
    expect((await fine<AdminStatus>("GET", "/api/admin/status")).meta.conversation_kinds).toBe(
      String(CONVERSATION_KINDS_VERSION),
    );
    const newer = String(CONVERSATION_KINDS_VERSION + 1);
    const { body } = await refusedAfter("guard-kinds", (sql) =>
      sql.exec("UPDATE app_meta SET value = ? WHERE key = 'conversation_kinds'", newer),
    );
    expect(body.reason).toContain(
      `Stored conversation kinds ${newer} are newer than this build's ${CONVERSATION_KINDS_VERSION}`,
    );
    const { body: garbled } = await refusedAfter("guard-kinds-garbled", (sql) =>
      sql.exec("UPDATE app_meta SET value = 'two' WHERE key = 'conversation_kinds'"),
    );
    expect(garbled.reason).toContain("Stored conversation kinds two");
  });

  it("refuses tasks written by a newer Pi Durable, and still allows an export", async () => {
    const { body, call } = await refusedAfter("guard-task", (sql) =>
      sql.exec(
        "UPDATE tasks SET record = json_set(record, '$.version', 99) WHERE json_extract(record, '$.kind') = 'pi.generation'",
      ),
    );
    expect(body.reason).toContain("pi.generation v99 (this build: v3)");

    // The data this build can't open can still be exported, to restore elsewhere.
    const exported = await exportAll(call);
    expect(exported.rows.length).toBeGreaterThan(0);
    expect((await call<AdminStatus>("GET", "/api/admin/status")).state.kind).toBe("refused");
  });
});

describe("export pages", () => {
  it("pages by rows and size, keeps blobs, and restores tables with integer primary keys", async () => {
    await runInDurableObject(env.AGENT.getByName("pages"), async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("CREATE TABLE a_items (id INTEGER PRIMARY KEY, name TEXT, data BLOB)");
      sql.exec("CREATE TABLE b_notes (body TEXT)");
      sql.exec("CREATE INDEX b_notes_body ON b_notes (body)");
      for (let index = 1; index <= 5; index += 1) {
        sql.exec(
          "INSERT INTO a_items (id, name, data) VALUES (?, ?, ?)",
          index * 10,
          `item ${index}`,
          new Uint8Array([index, 0, 255]).buffer,
        );
      }
      sql.exec("INSERT INTO b_notes (body) VALUES ('x'), ('y')");

      const schema = readSchema(sql).filter(
        ({ table }) => table === "a_items" || table === "b_notes",
      );
      const pages: ExportPage[] = [];
      let page: ExportPage | undefined;
      do {
        page = exportPage(sql, schema, page?.next, { maxRows: 2, maxChars: 10_000 });
        pages.push(page);
      } while (page.next !== undefined);
      const rows = pages.flatMap(({ rows: pageRows }) => pageRows);
      expect(pages.map(({ rows: pageRows }) => pageRows.length)).toEqual([2, 2, 2, 1]);
      expect(rows.map(({ table }) => table)).toEqual([
        ...Array(5).fill("a_items"),
        "b_notes",
        "b_notes",
      ]);
      expect(rows[0]!.values.data).toEqual({ $b64: btoa(String.fromCharCode(1, 0, 255)) });

      // A size limit cuts a page early.
      expect(exportPage(sql, schema, undefined, { maxRows: 100, maxChars: 1 }).rows).toHaveLength(
        1,
      );

      // Restore into fresh tables: drop and recreate from the exported DDL.
      sql.exec("DROP TABLE a_items");
      sql.exec("DROP TABLE b_notes");
      restoreSchema(sql, {
        format: "mipi-export",
        formatVersion: 1,
        exportedAt: "",
        meta: {},
        schema,
      });
      restoreRows(sql, schema, rows);
      const restored = sql
        .exec<{ id: number; data: ArrayBuffer }>("SELECT id, data FROM a_items ORDER BY id")
        .toArray();
      expect(restored.map(({ id }) => id)).toEqual([10, 20, 30, 40, 50]);
      expect([...new Uint8Array(restored[2]!.data)]).toEqual([3, 0, 255]);
      expect(rowCounts(sql)).toMatchObject({ a_items: 5, b_notes: 2 });
      expect(() => restoreRows(sql, schema, [{ table: "_cf_KV", rowid: 1, values: {} }])).toThrow(
        /unknown table/,
      );
    });
  });
});
