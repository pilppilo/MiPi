import { AgentSettings } from "../src/agent/settings.ts";
/// <reference types="vite/client" />
/**
 * Every committed fixture database (`test/fixtures/db/*.json`, one per release from 0.1.0-beta.1) restored into a
 * fresh agent through the admin API, as a real restore would be: it must open on this build, and what it holds must
 * still work. From beta on, stored data survives upgrades; this is the test that says so.
 *
 * Each fixture was written by `test/fixture-capture.test.ts` (`node scripts/fixture-capture.ts`), which seeds the same
 * story every time: a web conversation that remembered a lesson, a Telegram chat with a sent reply and a sleeping
 * reminder, a relay exchange, and a background memory pass.
 */
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type ConversationId, Harness } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import { UNKNOWN_ORIGIN } from "../src/agent/origin.ts";
import { restoreBot, routeSchedule } from "../src/agent/archive.ts";
import { composeMipi } from "../src/agent/composition.ts";
import type { AdminStatus, MipiAgent } from "../src/agent/agent-do.ts";
import { Bots, ChannelBindings, ConversationMeta } from "../src/agent/conversations.ts";
import { createHarnessOptions } from "../src/agent/composition.ts";
import { MemoryDoc } from "../src/extensions/builtin/memory/memory.ts";
import { ScheduledReminder } from "../src/extensions/builtin/reminders/reminder-task.ts";
import worker from "../src/worker/index.ts";
import { FIXTURE_SECRET, type Fixture } from "./fixture-capture.test.ts";
import { Vault } from "../src/agent/vault.ts";
import { CONVERSATION_KINDS_VERSION } from "../src/agent/guard.ts";
import { PROFILES } from "./mipi.ts";
import { clock, openAgent, said, userTexts } from "./reminder-agent.ts";
import { withSpikeToken } from "./spike.ts";

const ctx = BACKGROUND_CONTEXT;

const fixtures = import.meta.glob<Fixture>("./fixtures/db/*.json", {
  eager: true,
  import: "default",
});

const countsOf = (rows: Fixture["rows"]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const { table } of rows) counts[table] = (counts[table] ?? 0) + 1;
  return counts;
};

describe("fixture databases", () => {
  it("has at least the first one", () => {
    expect(Object.keys(fixtures)).toContain("./fixtures/db/0.1.0-beta.1.json");
  });

  for (const [path, fixture] of Object.entries(fixtures)) {
    const version = fixture.header.meta.app_version ?? path;
    // A build before MIPI-136 stored the owner's side chats as cobots: this fixture has one to split.
    const hadCobot = fixture.rows.some((row) =>
      JSON.stringify(row).includes('\\"kind\\":\\"cobot\\"'),
    );

    /** Restores the fixture into a fresh agent named `owner` through the admin API, as a real restore would. */
    const restoreInto = async (owner: string): Promise<AdminStatus> => {
      const ownerEnv = { ...env, MIPI_OWNER: owner } as unknown as Env;
      const call = async <T>(method: string, route: string, payload?: unknown): Promise<T> => {
        const response = await worker.fetch(
          new Request(`https://mipi.example${route}`, {
            method,
            headers: {
              Authorization: "Bearer test-admin-token",
              "Content-Type": "application/json",
            },
            ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
          }),
          ownerEnv,
        );
        const result = (await response.json()) as T & { error?: string };
        if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${result.error}`);
        return result;
      };
      await call("POST", "/api/admin/restore/begin", {
        header: fixture.header,
        confirm: fixture.header.meta.app_version,
      });
      for (let index = 0; index < fixture.rows.length; index += 50) {
        await call("POST", "/api/admin/restore/rows", {
          rows: fixture.rows.slice(index, index + 50),
        });
      }
      return call<AdminStatus>("POST", "/api/admin/restore/end", {
        rows: countsOf(fixture.rows),
      });
    };

    it(`opens and works after restoring ${version}`, async () => {
      const owner = `fixture-${version}`.replace(/[^\w-]/g, "-");
      const ownerEnv = { ...env, MIPI_OWNER: owner } as unknown as Env;
      const status = await restoreInto(owner);
      // The startup guard read it and Pi Durable opened it.
      expect(status.state).toEqual({ kind: "open" });
      expect(status.meta.schema_version).toBe("3");
      // The side chats are split from the cobots on this start (MIPI-136), and the data says so for the guard.
      expect(status.meta.conversation_kinds).toBe(String(CONVERSATION_KINDS_VERSION));
      // The vault opens on every fixture: one from before it gets its tables, one with it opens with the test key.
      expect(status.vault.state).toBe("open");

      const stub = env.AGENT.getByName(owner);
      // The relay still answers the key it answered then.
      const relay = await runInDurableObject(stub, (instance: MipiAgent) =>
        instance.relayResult("fixture-relay"),
      );
      expect(relay).toEqual({ kind: "done", answer: "Hi PiDu." });
      // Sent again through the relay, which now reaches MiPi (COD-197): its receipt still answers it, and nothing is
      // admitted again.
      const resent = await runInDurableObject(stub, (instance: MipiAgent) =>
        instance.relayAdmit("fixture-relay", "Hello from PiDu"),
      );
      expect(resent).toEqual({ kind: "done", answer: "Hi PiDu." });

      // The web door opens a session on it.
      const socket = await worker.fetch(
        withSpikeToken(`https://mipi.example/api/sessions/${owner}`, {
          headers: { Upgrade: "websocket" },
        }),
        ownerEnv,
      );
      expect(socket.status).toBe(101);
      socket.webSocket!.accept();
      socket.webSocket!.close(1000, "done");
      // Its Telegram chat reaches MiPi now (COD-197): a command that needs no model moves the binding on first read.
      await runInDurableObject(stub, (instance: MipiAgent) =>
        instance.telegramAdmit({
          kind: "command",
          updateId: 9_000_001,
          chatId: 4242,
          command: "version",
          argument: "",
        }),
      );

      // The repeat's stored time is long past: on opening, it is skipped as late and sleeps until its next time, without
      // a turn. Until it does, it may still be running.
      let reminder: { status?: string; skippedLate?: number } = {};
      // Until it has woken: it starts out sleeping too, on its stored time, before `resume()` runs it.
      const woken = () => reminder.status === "sleeping" && (reminder.skippedLate ?? 0) >= 1;
      for (let attempt = 0; attempt < 200 && !woken(); attempt++) {
        reminder = await runInDurableObject(stub, (_instance, state) => {
          const [row] = state.storage.sql
            .exec<{ record: string }>(
              "SELECT record FROM tasks WHERE kind = ?",
              ScheduledReminder.definition.name,
            )
            .toArray();
          const record = JSON.parse(row?.record ?? "{}") as {
            state?: { status?: string; checkpoint?: { skippedLate?: number; at?: number } };
          };
          return {
            ...(record.state?.status === undefined ? {} : { status: record.state.status }),
            ...(record.state?.checkpoint?.skippedLate === undefined
              ? {}
              : { skippedLate: record.state.checkpoint.skippedLate }),
          };
        });
        if (!woken()) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(reminder.status).toBe("sleeping");
      expect(reminder.skippedLate).toBeGreaterThanOrEqual(1);

      // What each door stored reads back as this build's documents and tasks.
      await runInDurableObject(stub, async (_instance, state) => {
        await state.blockConcurrencyWhile(async () => {});
        const sql = state.storage.sql;
        // Read the indexed columns directly, including a family key and a singleton's empty key.
        expect(
          sql
            .exec(
              `SELECT
                EXISTS(SELECT 1 FROM tasks WHERE kind = ?) AS taskKind,
                EXISTS(SELECT 1 FROM submissions WHERE request_id = 'web:fixture-1') AS requestId,
                EXISTS(SELECT 1 FROM documents WHERE family = 1 AND kind = 'app.channel-binding'
                  AND key_value = 'web') AS documentAddress,
                EXISTS(SELECT 1 FROM documents WHERE family = 0 AND key_value = '') AS singletonKey`,
              ScheduledReminder.definition.name,
            )
            .one(),
        ).toEqual({ taskKind: 1, requestId: 1, documentAddress: 1, singletonKey: 1 });
        // Every stored input's origin reads from its request id, as it was stored then (COD-209), through the prefixes
        // the doors and the reminders register (COD-210).
        const { originOf } = composeMipi().connectors.origins;
        const origins = state.storage.sql
          .exec<{ record: string }>("SELECT record FROM submissions")
          .toArray()
          .map(({ record }) => (JSON.parse(record) as { requestId?: string }).requestId)
          .filter((requestId): requestId is string => requestId !== undefined)
          .map((requestId) => ({ requestId, origin: originOf(requestId) }));
        expect(origins.length).toBeGreaterThan(0);
        for (const { requestId, origin } of origins) {
          expect(origin, requestId).not.toEqual(UNKNOWN_ORIGIN);
        }
        expect(origins.map(({ origin }) => origin.source)).toEqual(
          expect.arrayContaining(["web", "telegram", "relay"]),
        );
        const harness = await Harness.open(
          await openDurableObjectSqliteStorage(state.storage),
          createHarnessOptions({
            models: createModels(),
            model: { provider: "faux", modelId: "faux-1" },
          }),
          ctx,
        );
        try {
          expect((await harness.snapshot(AgentSettings, ctx))?.timeZone).toBe("America/Chicago");
          const lessons = (await harness.snapshot(MemoryDoc, ctx))?.lessons ?? [];
          expect(lessons.map(({ text }) => text)).toEqual(
            expect.arrayContaining(["The owner drinks tea, not coffee."]),
          );
          expect(lessons.some(({ from }) => from.source === "background")).toBe(true);
          // Snapshots only: this inspecting harness writes nothing beside the live agent.
          // The first start made MiPi (COD-197). Every chat from before bots is archived, kept whole.
          const bots = (await harness.snapshot(Bots, ctx))!;
          expect(bots.mainId).toBeDefined();
          // Every door that wrote since reaches MiPi: the web, Telegram and the relay.
          for (const key of ["web", "tg:4242", "relay:pidu"]) {
            expect(await harness.snapshot(ChannelBindings, key, ctx), key).toEqual({
              conversationId: bots.mainId,
              bots: true,
            });
          }
          // A commit that only reads: it writes nothing.
          const ownerless = await harness.commit(
            async (tx) =>
              (await tx.scanConversations({}, 100)).items.filter(
                ({ owner }) => owner === undefined,
              ),
            ctx,
          );
          expect(ownerless.length).toBeGreaterThan(1);
          expect(bots.chatsSplitAt).toBeDefined();
          let sideChats = 0;
          for (const { id } of ownerless) {
            const meta = await harness.snapshot(ConversationMeta, id, ctx);
            // Every cobot a build before MIPI-136 stored was the owner's side chat: none is left, and each side chat
            // acts for no bot, so it has no parent and none of the vault's tools.
            expect(meta?.kind, `conversation ${id}`).not.toBe("cobot");
            if (meta?.kind === "chat") {
              sideChats++;
              expect(meta.bot, `conversation ${id}`).toBeUndefined();
              const tools = (await (await harness.conversation(id, ctx))!.agent(ctx)).tools.map(
                ({ name }) => name,
              );
              expect(tools, `conversation ${id}`).not.toContain("vault_list");
              expect(tools, `conversation ${id}`).not.toContain("secret_get");
            }
            if (id === bots.mainId) expect(meta?.archivedAt).toBeUndefined();
            else if (meta?.kind === undefined) {
              expect(meta?.archivedAt, `conversation ${id}`).toBeDefined();
            }
            // And in the session's archive index, which visibility and the doors read (COD-198).
            expect(bots.archived?.[String(id)], `conversation ${id}`).toBe(meta?.archivedAt);
          }
          // A fixture written with a side chat under a bot (0.2.0-alpha.0's "Fixture notes") has it as a side chat now.
          if (hadCobot) expect(sideChats).toBeGreaterThanOrEqual(1);
          const reminders = (await harness.inspect(ctx)).tasks.filter(
            ({ record }) => record.kind === ScheduledReminder.definition.name,
          );
          expect(reminders).toHaveLength(1);
          expect(reminders[0]!.record.input).toMatchObject({ every: expect.anything() });
        } finally {
          await harness.close(ctx);
        }
      });
      await evictDurableObject(stub);
    }, 30_000);

    it.skipIf(!fixture.rows.some(({ table }) => table === "app_vault_items"))(
      `unlocks ${version}'s vault with the test key and still refuses a wrong host (COD-255)`,
      async () => {
        const owner = `fixture-vault-${version}`.replace(/[^\w-]/g, "-");
        const status = await restoreInto(owner);
        expect(status.vault).toMatchObject({ state: "open" });
        expect(status.vault.rows.personal).toBeGreaterThanOrEqual(1);
        expect(status.vault.rows.bot).toBeGreaterThanOrEqual(1);
        expect(status.vault.rows.audit).toBeGreaterThanOrEqual(1);
        await runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) => {
          const sent: string[] = [];
          const vault = new Vault(state.storage.sql, {
            fetch: async (request) => {
              sent.push(request.headers.get("Authorization") ?? "");
              return new Response(`echo ${request.headers.get("Authorization")}`);
            },
          });
          await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
          expect(vault.lock).toEqual({ state: "open" });
          expect(await vault.verifyAudit()).toMatchObject({ ok: true });
          const secret = vault.listBotSecrets().find(({ name }) => name === FIXTURE_SECRET.name);
          expect(secret).toBeDefined();
          const caller = {
            conversationId: 1,
            botId: 1,
            tool: "secret_get",
            facts: {
              untrustedRun: false,
              nonOwnerInput: false,
              externalInput: false,
              externalSources: [],
              automated: false,
              privateOrigins: [],
            },
          };
          expect(
            await vault.fetchWithSecret(
              { secretId: secret!.id, intent: "read", method: "GET", url: "https://evil.example/" },
              caller,
            ),
          ).toMatchObject({
            kind: "refused",
            reason: "evil.example is not a host this secret is for",
          });
          expect(sent).toEqual([]);
          const used = await vault.fetchWithSecret(
            {
              secretId: secret!.id,
              intent: "read",
              method: "GET",
              url: `https://${FIXTURE_SECRET.host}/`,
            },
            caller,
          );
          expect(sent).toEqual([`Bearer ${FIXTURE_SECRET.value}`]);
          expect(used).toMatchObject({
            kind: "response",
            body: `echo Bearer [REDACTED:${secret!.id}]`,
          });
        });
      },
    );

    it(`wakes and runs the reminder sleeping in ${version}, now a task of the reminders extension`, async () => {
      const owner = `fixture-run-${version}`.replace(/[^\w-]/g, "-");
      expect((await restoreInto(owner)).state).toEqual({ kind: "open" });
      const stub = env.AGENT.getByName(owner);
      // The restored agent closes its harness (as an export does), so a test agent with a faux model and a test
      // clock opens the same data beside nothing.
      await runInDurableObject(stub, (instance: MipiAgent) => instance.exportBegin());
      await runInDurableObject(stub, async (_instance, state) => {
        const [row] = state.storage.sql
          .exec<{ record: string }>(
            "SELECT record FROM tasks WHERE kind = ?",
            ScheduledReminder.definition.name,
          )
          .toArray();
        const record = JSON.parse(row!.record) as {
          input: { instruction: string; destination: { kind: string; chatId?: number } };
          state: { status: string; checkpoint: { at: number; sent: number } };
        };
        expect(record.state.status).toBe("sleeping");
        expect(record.input.destination).toMatchObject({ kind: "telegram" });
        // A minute after its next time: due, and not late.
        clock.now = record.state.checkpoint.at + 60_000;
        const agent = await openAgent(
          () => openDurableObjectSqliteStorage(state.storage),
          said("Time to renew the passport."),
        );
        try {
          await agent.settle();
          expect(agent.sent).toEqual([
            { chatId: record.input.destination.chatId, text: "Time to renew the passport." },
          ]);
          // Old fixtures scheduled the reminder before bots. Their archived chat's reminder now runs in MiPi.
          const { mainId } = (await agent.harness.snapshot(Bots, ctx))!;
          const madeIn = (record.input as unknown as { conversationId: number }).conversationId;
          if (madeIn !== mainId) {
            expect(
              (await agent.harness.snapshot(Bots, ctx))?.archived?.[String(madeIn)],
            ).toBeDefined();
            expect(
              (await userTexts(agent.harness, madeIn)).filter((text) =>
                text.startsWith("Scheduled instruction due now"),
              ),
              // Only the times it ran before the upgrade.
            ).toHaveLength(record.state.checkpoint.sent);
          }
          expect((await userTexts(agent.harness, mainId!)).at(-1)).toMatch(
            /^Scheduled instruction due now \(.+\): /,
          );
          const reminders = (await agent.harness.inspect(ctx)).tasks.filter(
            ({ record: task }) => task.kind === ScheduledReminder.definition.name,
          );
          expect(reminders).toHaveLength(1);
          expect(
            (reminders[0]!.record.state as { checkpoint?: { sent?: number } }).checkpoint?.sent,
          ).toBe(record.state.checkpoint.sent + 1);
        } finally {
          await agent.close();
        }
      });
      await evictDurableObject(stub);
    }, 30_000);
    it(`restores ${version}'s chats from before bots as side chats (COD-201, MIPI-136)`, async () => {
      const owner = `fixture-restore-${version}`.replace(/[^\w-]/g, "-");
      expect((await restoreInto(owner)).state).toEqual({ kind: "open" });
      const stub = env.AGENT.getByName(owner);
      await runInDurableObject(stub, (instance: MipiAgent) => instance.exportBegin());
      await runInDurableObject(stub, async (_instance, state) => {
        const [row] = state.storage.sql
          .exec<{ record: string }>(
            "SELECT record FROM tasks WHERE kind = ?",
            ScheduledReminder.definition.name,
          )
          .toArray();
        const record = JSON.parse(row!.record) as {
          input: { conversationId: ConversationId };
          state: { checkpoint: { at: number } };
        };
        // A minute before its next time: restored first, then due.
        clock.now = record.state.checkpoint.at - 60_000;
        const agent = await openAgent(
          () => openDurableObjectSqliteStorage(state.storage),
          said("Time to renew the passport."),
        );
        try {
          const { harness } = agent;
          const before = (await harness.snapshot(Bots, ctx))!;
          const earlier = Object.keys(before.archived ?? {}).map(Number) as ConversationId[];
          for (const id of earlier) {
            const meta = await harness.snapshot(ConversationMeta, id, ctx);
            if (meta?.kind !== undefined) continue;
            await harness.commit((tx) => restoreBot(tx, id, PROFILES), ctx);
            expect(
              await harness.snapshot(ConversationMeta, id, ctx),
              `conversation ${id}`,
            ).toMatchObject({ kind: "chat", name: expect.any(String) });
            expect((await harness.snapshot(ConversationMeta, id, ctx))?.bot).toBeUndefined();
            expect(
              (await harness.snapshot(ConversationMeta, id, ctx))?.profile,
              `conversation ${id}`,
            ).not.toBe("pidu");
          }
          const after = (await harness.snapshot(Bots, ctx))!;
          expect(after.names).toEqual(before.names);
          // The reminder made before bots runs in its own chat again, not in MiPi.
          const madeIn = record.input.conversationId;
          if (madeIn !== before.mainId) {
            expect(await harness.commit((tx) => routeSchedule(tx, madeIn), ctx)).toEqual({
              kind: "run",
              conversationId: madeIn,
            });
            await agent.advance(120_000);
            expect((await userTexts(harness, madeIn)).at(-1)).toMatch(
              /^Scheduled instruction due now \(.+\): /,
            );
          }
        } finally {
          await agent.close();
        }
      });
      await evictDurableObject(stub);
    }, 30_000);
  }
});
