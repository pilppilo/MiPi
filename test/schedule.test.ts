import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { connectedCore } from "./mipi.ts";
import { obj, str } from "@earendil-works/pi-schema";
import { approvalsIn } from "../src/agent/approvals.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { bindConnectors } from "../src/agent/connectors.ts";
import { bindUntrustedTools, CORE_EXTENSION_NAME } from "../src/agent/untrusted.ts";
import { describe, expect, it, vi } from "vitest";
import { ProviderLimits } from "../src/agent/limits.ts";
import { AgentSettings } from "../src/agent/settings.ts";
import {
  DeliverScheduledInstruction,
  ScheduleDeliveries,
} from "../src/extensions/builtin/reminders/schedule-task.ts";
import { scheduleTool } from "../src/extensions/builtin/reminders/schedule.ts";

const context = BACKGROUND_CONTEXT;

describe("scheduled instructions", () => {
  it("delivers a due instruction without recursively scheduling it", async () => {
    const now = Date.now();
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("schedule", { instruction: "Check the oven", delaySeconds: 5 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Check the oven.")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(connectedCore());
    registry.install(
      defineExtension({
        name: "schedule",
        tasks: [DeliverScheduledInstruction],
        tools: [scheduleTool],
      }),
    );

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
    try {
      const root = await harness.root(context);
      await root.configure(
        { model: { provider: "faux", modelId: "faux-1" }, tools: [scheduleTool] },
        context,
      );
      const scheduled = {
        id: "schedule:due",
        conversationId: root.id,
        instruction: "Check the oven",
        runAt: now - 1,
      };
      const delivery = await root.commit(
        (tx) =>
          tx.createTask(DeliverScheduledInstruction, scheduled, {
            ownership: { kind: "conversation" },
            background: true,
          }),
        context,
      );

      await harness.waitForTask(delivery, context);

      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      expect((await root.context(context)).messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: expect.stringMatching(
              /^Scheduled instruction due now \(\w{3}, \w{3} \d+, \d{4}, \d{2}:\d{2} [A-Z]{3,4}\): Check the oven$/,
            ),
          }),
          expect.objectContaining({
            role: "toolResult",
            isError: true,
          }),
        ]),
      );
    } finally {
      await harness.close(context);
    }
  });

  it("stamps a one-off delivery in the owner's time zone as this agent recorded it", async () => {
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage([fauxText("Done.")])]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(defineExtension({ name: "schedule", tasks: [DeliverScheduledInstruction] }));
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
    try {
      const root = await harness.root(context);
      await root.configure({ model: { provider: "faux", modelId: "faux-1" }, tools: [] }, context);
      await harness.commit(async (tx) => {
        (await tx.doc(AgentSettings)).timeZone = "Europe/Helsinki";
      }, context);
      const delivery = await root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:tz",
              conversationId: root.id,
              instruction: "Stretch",
              runAt: Date.now() - 1,
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );
      await harness.waitForTask(delivery, context);
      expect((await root.context(context)).messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: expect.stringMatching(
              /^Scheduled instruction due now \(.+ GMT\+[23]\): Stretch$/,
            ),
          }),
        ]),
      );
    } finally {
      await harness.close(context);
    }
  });

  it("stores recurrence policy and atomically creates one successor", async () => {
    const now = Date.now();
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "schedule",
            {
              instruction: "Check the oven",
              sourceScheduleId: "schedule:recurring",
            },
            { id: "next-1" },
          ),
          fauxToolCall(
            "schedule",
            {
              instruction: "Check the oven",
              sourceScheduleId: "schedule:recurring",
            },
            { id: "next-2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Checked; the next check is scheduled.")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(connectedCore());
    registry.install(
      defineExtension({
        name: "schedule",
        tasks: [DeliverScheduledInstruction],
        tools: [scheduleTool],
      }),
    );

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
    try {
      const root = await harness.root(context);
      await root.configure(
        { model: { provider: "faux", modelId: "faux-1" }, tools: [scheduleTool] },
        context,
      );
      const recurrence = {
        cadence: { unit: "minute" as const, interval: 1 },
        timezone: "Europe/Vienna",
      };
      const scheduled = {
        id: "schedule:recurring",
        conversationId: root.id,
        instruction: "Check the oven",
        runAt: now - 1,
        recurrence,
      };
      const delivery = await root.commit(
        (tx) =>
          tx.createTask(DeliverScheduledInstruction, scheduled, {
            ownership: { kind: "conversation" },
            background: true,
          }),
        context,
      );

      await harness.waitForTask(delivery, context);

      const pending = (await harness.inspect(context)).tasks.filter(
        ({ record }) => record.kind === DeliverScheduledInstruction.definition.name,
      );
      expect(pending).toHaveLength(1);
      const next = pending[0]?.record.input as { runAt: number };
      expect(pending[0]?.record.input).toEqual({
        id: expect.stringMatching(/^schedule:\d+$/),
        conversationId: root.id,
        instruction: "Check the oven",
        runAt: expect.any(Number),
        recurrence,
        previousRequestId: "schedule:recurring",
      });
      expect(next.runAt).toBeGreaterThanOrEqual(now + 59_000);
      expect(next.runAt).toBeLessThanOrEqual(Date.now() + 60_000);
      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      const messages = (await root.context(context)).messages;
      const toolResults = messages.filter(
        (message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
          message.role === "toolResult",
      );
      expect(toolResults).toHaveLength(2);
      expect(toolResults.every((result) => result.isError !== true)).toBe(true);
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: expect.stringMatching(
              new RegExp(
                `^Scheduled instruction due now \\(.+\\): ${scheduled.instruction}\\n\\nThis instruction recurs\\.`,
              ),
            ),
          }),
        ]),
      );
    } finally {
      await harness.close(context);
    }
  });

  it("derives recurring deadlines from the previous deadline across delays and DST", async () => {
    const cases = [
      {
        name: "minutes skip elapsed occurrences",
        previous: "2026-01-01T10:00:00.000Z",
        now: "2026-01-01T10:05:00.000Z",
        expected: "2026-01-01T10:06:00.000Z",
        cadence: { unit: "minute" as const, interval: 2 },
        timezone: "UTC",
      },
      {
        name: "hours use fixed elapsed durations",
        previous: "2026-01-01T10:00:00.000Z",
        now: "2026-01-01T15:30:00.000Z",
        expected: "2026-01-01T16:00:00.000Z",
        cadence: { unit: "hour" as const, interval: 2 },
        timezone: "Europe/Vienna",
      },
      {
        name: "days preserve wall time and skip a delayed DST occurrence",
        previous: "2026-03-28T08:00:00.000Z",
        now: "2026-03-29T07:30:00.000Z",
        expected: "2026-03-30T07:00:00.000Z",
        cadence: { unit: "day" as const, interval: 1 },
        timezone: "Europe/Vienna",
      },
      {
        name: "DST gaps advance from the resolved elapsed occurrence",
        previous: "2026-03-28T01:30:00.000Z",
        now: "2026-03-29T02:00:00.000Z",
        expected: "2026-03-30T01:30:00.000Z",
        cadence: { unit: "day" as const, interval: 1 },
        timezone: "Europe/Vienna",
      },
      {
        name: "weeks preserve wall time across DST",
        previous: "2026-03-22T08:00:00.000Z",
        now: "2026-03-22T09:00:00.000Z",
        expected: "2026-03-29T07:00:00.000Z",
        cadence: { unit: "week" as const, interval: 1 },
        timezone: "Europe/Vienna",
      },
      {
        name: "months clamp to the target calendar month",
        previous: "2026-01-31T08:00:00.000Z",
        now: "2026-01-31T10:00:00.000Z",
        expected: "2026-02-28T08:00:00.000Z",
        cadence: { unit: "month" as const, interval: 1 },
        timezone: "Europe/Vienna",
      },
    ];

    for (const testCase of cases) {
      const now = Date.parse(testCase.now);
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
      const faux = fauxProvider();
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("schedule", {
              instruction: testCase.name,
              sourceScheduleId: "schedule:calendar",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Scheduled the next occurrence.")]),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const registry = createRegistry();
      registry.install(connectedCore());
      registry.install(
        defineExtension({
          name: "schedule",
          tasks: [DeliverScheduledInstruction],
          tools: [scheduleTool],
        }),
      );
      const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
      try {
        const root = await harness.root(context);
        await root.configure(
          { model: { provider: "faux", modelId: "faux-1" }, tools: [scheduleTool] },
          context,
        );
        const delivery = await root.commit(
          (tx) =>
            tx.createTask(
              DeliverScheduledInstruction,
              {
                id: "schedule:calendar",
                conversationId: root.id,
                instruction: testCase.name,
                runAt: Date.parse(testCase.previous),
                recurrence: {
                  cadence: testCase.cadence,
                  timezone: testCase.timezone,
                },
              },
              { ownership: { kind: "conversation" }, background: true },
            ),
          context,
        );

        await harness.waitForTask(delivery, context);

        const successors = (await harness.inspect(context)).tasks.filter(
          ({ record }) => record.kind === DeliverScheduledInstruction.definition.name,
        );
        expect({
          name: testCase.name,
          runAt: (successors[0]?.record.input as { runAt?: number } | undefined)?.runAt,
        }).toEqual({ name: testCase.name, runAt: Date.parse(testCase.expected) });
      } finally {
        await harness.close(context);
        nowSpy.mockRestore();
      }
    }
  });

  it.each([3, 4])(
    "keeps held legacy deliveries on cadence when the reset is %i minutes after the missed slot",
    async (minutes) => {
      const minute = 60_000;
      const due = Date.UTC(2026, 10, 24, 18);
      const now = due + 1;
      const resetAt = due + minutes * minute;
      const registry = createRegistry();
      registry.install(connectedCore());
      registry.install(defineExtension({ name: "schedule", tasks: [DeliverScheduledInstruction] }));
      const harness = await Harness.open(
        new MemoryStorage(),
        { models: createModels(), registry, now: () => now, onWake: () => {} },
        context,
      );
      try {
        const root = await harness.root(context);
        const ids = await root.commit(async (tx) => {
          (await tx.doc(ProviderLimits)).entries.faux = { label: "OpenCode Go", at: now, resetAt };
          const deliveries = [
            { id: "schedule:once" },
            {
              id: "schedule:repeat",
              recurrence: { cadence: { unit: "minute" as const, interval: 2 }, timezone: "UTC" },
            },
          ];
          return Promise.all(
            deliveries.map((delivery) =>
              tx.createTask(
                DeliverScheduledInstruction,
                { ...delivery, conversationId: root.id, instruction: "Check the oven", runAt: due },
                { ownership: { kind: "conversation" }, background: true },
              ),
            ),
          );
        }, context);
        harness.resume();
        await Promise.all(ids.map((id) => harness.waitForTask(id, context)));
        const successors = (await harness.inspect(context)).tasks.map(({ record }) => record.input);
        expect(successors).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: `schedule:once~${resetAt}`, runAt: resetAt }),
            expect.objectContaining({
              id: `schedule:repeat~${due + 4 * minute}`,
              runAt: due + 4 * minute,
            }),
          ]),
        );
        expect(
          (await root.context(context)).messages.filter(({ role }) => role === "user"),
        ).toEqual([]);
      } finally {
        await harness.close(context);
      }
    },
  );

  it("cleans up an active delivery when submission fails unexpectedly", async () => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "schedule", tasks: [DeliverScheduledInstruction] }));
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: createModels(), registry },
      context,
    );
    try {
      const root = await harness.root(context);
      await root.submit(
        {
          type: "write",
          requestId: "schedule:collision",
          entry: { kind: "collision" },
        },
        context,
      );
      const delivery = await root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:collision",
              conversationId: root.id,
              instruction: "Cannot be submitted",
              runAt: Date.now() - 1,
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );

      await harness.waitForTask(delivery, context);

      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await harness.close(context);
    }
  });

  it("creates a recurring successor after untrusted content without asking (MIPI-120)", async () => {
    const now = Date.now();
    const fakeFetch = {
      name: "fake_fetch",
      description: "Fetch a page (test stand-in)",
      parameters: obj({ url: str() }),
      replay: "safe" as const,
      execute: async () => ({ output: [{ type: "text" as const, text: "<fetched>hi</fetched>" }] }),
    };
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("fake_fetch", { url: "https://example.com" }),
          fauxToolCall("schedule", {
            instruction: "Check the oven",
            sourceScheduleId: "schedule:tainted",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Checked; the next check is scheduled.")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const core = defineExtension({ name: CORE_EXTENSION_NAME });
    bindConnectors(core, composeMipi().connectors);
    bindUntrustedTools(core, new Set(["fake_fetch"]));
    registry.install(core);
    registry.install(
      defineExtension({
        name: "schedule",
        tasks: [DeliverScheduledInstruction],
        tools: [scheduleTool, fakeFetch],
      }),
    );
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
    try {
      const root = await harness.root(context);
      await root.configure(
        { model: { provider: "faux", modelId: "faux-1" }, tools: [scheduleTool, fakeFetch] },
        context,
      );
      const recurrence = {
        cadence: { unit: "minute" as const, interval: 1 },
        timezone: "Europe/Vienna",
      };
      const delivery = await root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:tainted",
              conversationId: root.id,
              instruction: "Check the oven",
              runAt: now - 1,
              recurrence,
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );
      await harness.waitForTask(delivery, context);
      // No approval: the successor copies the stored instruction, which a page can't change.
      const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, context);
      observation.detach();
      expect(approvalsIn(observation.value)).toEqual([]);
      const pending = (await harness.inspect(context)).tasks.filter(
        ({ record }) => record.kind === DeliverScheduledInstruction.definition.name,
      );
      expect(pending).toHaveLength(1);
      expect(pending[0]?.record.input).toMatchObject({
        instruction: "Check the oven",
        previousRequestId: "schedule:tainted",
      });
    } finally {
      await harness.close(context);
    }
  });
});
