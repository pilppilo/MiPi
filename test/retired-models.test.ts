/**
 * Retired models (MIPI-105): conversations on a model the catalog no longer has move to the default, the owner is told
 * once, a model that is only off is left alone, and the built-in catalog is pinned so an upgrade names what it removes.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, configure, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import { composeMipi } from "../src/agent/composition.ts";
import type { DiagInput } from "../src/agent/diag.ts";
import { builtinCatalogIds, isRetiredModel } from "../src/agent/pi/models.ts";
import { catalogFingerprint, replaceRetiredModels } from "../src/agent/retired-models.ts";
import { AgentSettings } from "../src/agent/settings.ts";
import { DeliverScheduledInstruction } from "../src/extensions/builtin/reminders/schedule-task.ts";
import type { ModelThinkingLevel } from "../src/agent/pi/shared.ts";
import CATALOG from "./fixtures/model-catalog.json";

describe("isRetiredModel", () => {
  const noCustom = () => false;

  it("retires a built-in provider's model its catalog no longer has", () => {
    expect(isRetiredModel({ provider: "opencode-go", modelId: "hy4-flash-free" }, noCustom)).toBe(
      true,
    );
    expect(
      isRetiredModel({ provider: "opencode-go", modelId: "deepseek-v4.1-flash" }, noCustom),
    ).toBe(false);
  });

  it("never retires the owner's custom model, or a provider that isn't built in", () => {
    expect(
      isRetiredModel(
        { provider: "opencode-go", modelId: "my-own" },
        (p, id) => p === "opencode-go" && id === "my-own",
      ),
    ).toBe(false);
    expect(isRetiredModel({ provider: "my-gateway", modelId: "anything" }, noCustom)).toBe(false);
    expect(isRetiredModel({ provider: "faux", modelId: "gone" }, noCustom)).toBe(false);
  });
});

describe("the built-in model catalog", () => {
  it("is the one pinned in test/fixtures/model-catalog.json", () => {
    // A pi-ai upgrade that changes this fails here. Models it removes are moved off at the next open
    // (replaceRetiredModels): name them in the upgrade's changeset, then update the fixture.
    const current = builtinCatalogIds();
    const removed = CATALOG.filter((id) => !current.includes(id));
    const added = current.filter((id) => !CATALOG.includes(id));
    expect({ removed, added }).toEqual({ removed: [], added: [] });
  });
});

const GONE = { provider: "faux", modelId: "gone" };

async function agent() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const fallback = { provider: "faux", modelId: faux.provider.getModels()[0]!.id };
  const composition = composeMipi({ models, model: fallback });
  const harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
  const told: { id: string; text: string }[] = [];
  const diag: DiagInput[] = [];
  const sweep = (catalog = "c1", lane = fallback) =>
    replaceRetiredModels({
      harness,
      models,
      isRetired: (ref) => ref.provider === GONE.provider && ref.modelId === GONE.modelId,
      fallback: lane,
      catalog,
      delivery: {
        tellOwner: async (_tx, notice) => {
          told.push(notice);
          return true;
        },
      },
      diag: { emit: (event) => void diag.push(event) },
      now: 1_000,
      context: ctx,
    });
  const create = async (
    model: { provider: string; modelId: string },
    thinkingLevel: ModelThinkingLevel = "low",
  ) => {
    const { id } = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await harness.commit((tx) => configure(tx, id, { model, thinkingLevel }), ctx);
    return id;
  };
  /** A subagent's conversation: owned by a task, not the owner's chat. */
  const createOwned = async (model: { provider: string; modelId: string }) => {
    const root = await harness.root(ctx);
    const id = await harness.commit(async (tx) => {
      const task = await tx.createTask(
        DeliverScheduledInstruction,
        {
          id: "schedule:subagent",
          conversationId: root.id,
          instruction: "Later",
          runAt: Date.now() + 3_600_000,
        },
        { ownership: { kind: "conversation" }, conversationId: root.id, background: true },
      );
      return (await tx.createConversation({ ownership: { kind: "task", taskId: task } })).id;
    }, ctx);
    await harness.commit((tx) => configure(tx, id, { model, thinkingLevel: "low" }), ctx);
    return id;
  };
  const modelOf = (id: Awaited<ReturnType<typeof create>>) =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(AgentDoc, id);
      return { model: doc.model && { ...doc.model }, thinkingLevel: doc.thinkingLevel };
    }, ctx);
  return { harness, fallback, told, diag, sweep, create, createOwned, modelOf };
}

describe("replaceRetiredModels", () => {
  it("moves conversations on a retired model to the default, keeps the rest, and tells the owner once", async () => {
    const { harness, fallback, told, diag, sweep, create, modelOf } = await agent();
    const stale = await create(GONE);
    const fine = await create(fallback, "off");
    const report = await sweep();

    expect([...report.moved.entries()]).toEqual([["faux/gone", [stale]]]);
    expect(await modelOf(stale)).toMatchObject({ model: fallback });
    expect(await modelOf(fine)).toEqual({ model: fallback, thinkingLevel: "off" });
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toMatch(
      /^faux\/gone is no longer available after an update\. 1 chat was moved to /,
    );
    expect(told[0]!.text).toMatch(/Bot settings, or with \/model in Telegram\.$/);
    expect(diag.filter((event) => event.kind === "model.retired")).toEqual([
      expect.objectContaining({
        level: "warn",
        detail: { from: "faux/gone", to: `faux/${fallback.modelId}`, conversations: 1 },
      }),
    ]);
    // Stored as checked: the same catalog skips the scan.
    expect((await harness.snapshot(AgentSettings, ctx))?.modelCatalog).toBe("c1");
    await create(GONE);
    expect((await sweep()).moved.size).toBe(0);
    expect(told).toHaveLength(1);
    // A new catalog looks again.
    expect((await sweep("c2")).moved.size).toBe(1);
    await harness.close(ctx);
  });

  it("drops a retired default back to the lane's model", async () => {
    const { harness, fallback, told, sweep } = await agent();
    await harness.commit(async (tx) => {
      (await tx.doc(AgentSettings)).defaultModel = { ...GONE };
    }, ctx);
    const report = await sweep();
    expect(report.defaultReplaced).toEqual(GONE);
    expect(report.to).toEqual(fallback);
    expect((await harness.snapshot(AgentSettings, ctx))?.defaultModel).toBeUndefined();
    expect(told[0]!.text).toMatch(/The default model is back to /);
    await harness.close(ctx);
  });

  it("changes nothing when there is nothing to move to, and looks again next time", async () => {
    const { harness, diag, sweep, create, modelOf } = await agent();
    await harness.commit(async (tx) => {
      (await tx.doc(AgentSettings)).defaultModel = { provider: "faux", modelId: "missing-too" };
    }, ctx);
    const stale = await create(GONE);
    const report = await sweep();
    expect(report.blocked).toMatch(/isn't available either/);
    expect(await modelOf(stale)).toMatchObject({ model: GONE });
    expect(diag.some((event) => event.kind === "model.retired_blocked")).toBe(true);
    expect((await harness.snapshot(AgentSettings, ctx))?.modelCatalog).toBeUndefined();
    await harness.close(ctx);
  });

  it("keeps a retired default when the lane's model isn't available either", async () => {
    const { harness, told, diag, sweep, create, modelOf } = await agent();
    await harness.commit(async (tx) => {
      (await tx.doc(AgentSettings)).defaultModel = { ...GONE };
    }, ctx);
    const stale = await create(GONE);
    const report = await sweep("c1", { provider: "faux", modelId: "missing-too" });
    expect(report.blocked).toMatch(/faux\/missing-too isn't available either/);
    expect(report.defaultReplaced).toBeUndefined();
    const settings = await harness.snapshot(AgentSettings, ctx);
    expect(settings?.defaultModel).toEqual(GONE);
    expect(settings?.modelCatalog).toBeUndefined();
    expect(await modelOf(stale)).toMatchObject({ model: GONE });
    expect(told).toEqual([]);
    expect(diag.map((event) => event.kind)).toEqual(["model.retired_blocked"]);
    await harness.close(ctx);
  });

  it("records the catalog as checked when nothing is retired, even with no model to move to", async () => {
    const { harness, diag, sweep, create } = await agent();
    await harness.commit(async (tx) => {
      (await tx.doc(AgentSettings)).defaultModel = { provider: "faux", modelId: "missing-too" };
    }, ctx);
    await create({ provider: "faux", modelId: "faux-1" });
    expect(await sweep()).toEqual({ moved: new Map() });
    expect((await harness.snapshot(AgentSettings, ctx))?.modelCatalog).toBe("c1");
    expect(diag).toEqual([]);
    await harness.close(ctx);
  });

  it("clamps a moved chat's thinking level to what the new model takes", async () => {
    const { harness, fallback, sweep, create, modelOf } = await agent();
    // faux-1 doesn't reason, so "high" becomes "off".
    const stale = await create(GONE, "high");
    await sweep();
    expect(await modelOf(stale)).toEqual({ model: fallback, thinkingLevel: "off" });
    await harness.close(ctx);
  });

  it("moves a subagent's conversation without telling the owner when none of theirs changed", async () => {
    const { harness, fallback, told, diag, sweep, createOwned, modelOf } = await agent();
    const child = await createOwned(GONE);
    const report = await sweep();
    expect([...report.moved.values()]).toEqual([[child]]);
    expect(await modelOf(child)).toMatchObject({ model: fallback });
    expect(told).toEqual([]);
    // Still in Diagnostics, which counts every conversation moved.
    expect(diag.filter((event) => event.kind === "model.retired")).toEqual([
      expect.objectContaining({ detail: expect.objectContaining({ conversations: 1 }) }),
    ]);
    await harness.close(ctx);
  });

  it("does nothing and says nothing when no conversation is on a retired model", async () => {
    const { harness, told, diag, sweep, create } = await agent();
    await create({ provider: "faux", modelId: "faux-1" });
    expect((await sweep()).moved.size).toBe(0);
    expect(told).toEqual([]);
    expect(diag.filter((event) => event.source === "models")).toEqual([]);
    await harness.close(ctx);
  });
});

it("fingerprints a catalog by its ids", () => {
  expect(catalogFingerprint(["a/1", "b/2"])).toBe(catalogFingerprint(["a/1", "b/2"]));
  expect(catalogFingerprint(["a/1", "b/2"])).not.toBe(catalogFingerprint(["a/1"]));
  expect(catalogFingerprint([])).toMatch(/^0-/);
});
