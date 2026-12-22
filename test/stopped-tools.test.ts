/**
 * What a stopped tool call says it may have done (MIPI-157 PR 5a-1), on MiPi's real harness options and a faux model: the
 * owner's Stop, a parent's Stop and Redirect of a worker, and the calls that say nothing of the kind.
 */
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type Conversation,
  defineExtension,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { admitBotInput } from "../src/agent/bot-messages.ts";
import { createBot, createCobot, ensureBots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots } from "../src/agent/conversations.ts";
import type { MipiExtension } from "../src/agent/extensions.ts";
import { Origins } from "../src/agent/origin.ts";
import { BACKGROUND_CONTEXT } from "../src/agent/pi/context.ts";
import type { ConversationId, ToolRegistration } from "../src/agent/pi/durable.ts";
import type { ProfileTable } from "../src/agent/profiles.ts";
import { RunControl } from "../src/agent/run-control.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { webDoor } from "../src/doors/web/index.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";

const ctx = BACKGROUND_CONTEXT;
const object = { type: "object", properties: {}, additionalProperties: false } as const;

/** Tools that hang until they are stopped, and one that waits for the owner's yes. */
function tools() {
  const started = Promise.withResolvers<void>();
  const hangs = (name: string, replay: "safe" | "unsafe"): ToolRegistration => ({
    name,
    description: name,
    parameters: object as never,
    replay,
    execute: (_args, api, context) => {
      api.output("Half of it is out.");
      started.resolve();
      return new Promise((_resolve, reject) => {
        const stop = () => reject(new DOMException("Stopped", "AbortError"));
        if (context.abortSignal?.aborted) stop();
        else context.abortSignal?.addEventListener("abort", stop, { once: true });
      });
    },
  });
  const asks: ToolRegistration = {
    ...hangs("asks", "unsafe"),
    approval: { kind: "gate", describe: () => ({ summary: "Do it", reason: "It acts" }) },
  };
  const extension: MipiExtension = {
    name: "test-hanging",
    tier: "builtin",
    pi: defineExtension({
      name: "test-hanging",
      tools: [hangs("acts", "unsafe"), hangs("reads", "safe"), asks],
    }),
  };
  return { extension, started: started.promise };
}

async function open(
  tool: string,
  /** What a parent told to "call it off" does. */
  callOff?: readonly [string, Parameters<typeof fauxToolCall>[1]],
) {
  const { extension, started } = tools();
  const faux = fauxProvider();
  const requests: string[] = [];
  const answer: FauxResponseStep = (request) => {
    const last = JSON.stringify(request.messages.at(-1));
    requests.push(JSON.stringify(request.messages));
    if (callOff !== undefined && last.includes("call it off")) {
      return fauxAssistantMessage([fauxToolCall(...callOff)], { stopReason: "toolUse" });
    }
    return last.includes("use the tool")
      ? fauxAssistantMessage([fauxToolCall(tool, {})], { stopReason: "toolUse" })
      : fauxAssistantMessage([fauxText("ok")]);
  };
  faux.setResponses(Array.from({ length: 40 }, () => answer));
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [...BUILT_IN_EXTENSIONS, extension],
    profiles: Object.fromEntries(
      Object.entries(PROFILE_TABLE).map(([name, entry]) => [
        name,
        name === "empty" ? entry : { ...entry, tools: [...entry.tools, "acts", "reads", "asks"] },
      ]),
    ) as unknown as ProfileTable,
  });
  const harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
  await ensureBots(harness, composition.profiles, Date.now());
  const mainId = (await harness.snapshot(Bots, ctx))!.mainId as ConversationId;
  const main = (await harness.conversation(mainId, ctx))!;
  return { harness, main, started, requests, ...composition };
}

const results = async (chat: Conversation) =>
  (await chat.entries({ order: "ascending" }, 100, undefined, ctx)).items.flatMap((entry) => {
    const message = entry.model?.[0];
    return message?.role === "toolResult" ? [JSON.stringify(message.content)] : [];
  });

const stop = (harness: Harness, chat: Conversation) =>
  new RunControl({
    harness,
    queue: new KeyedSerialQueue(),
    origins: new Origins(webDoor.origins ?? []),
    arm: async () => {},
  }).stop(chat, "stop-1");

describe("a tool call the owner stops", () => {
  it("says its outcome is unknown when it can't safely run again, and keeps what it reported", async () => {
    const { harness, main, started, requests } = await open("acts");
    try {
      await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await started;
      await stop(harness, main);
      const [result] = await results(main);
      expect(result).toContain("Tool acts was stopped while it was running");
      expect(result).toContain("may have happened anyway");
      expect(result).toContain("Half of it is out.");
      expect(result).not.toContain("was aborted");
      // The model reads it with the owner's next message.
      await (
        await main.submit({ type: "input", content: "did it work?", requestId: "web:2" }, ctx)
      ).wait(ctx);
      expect(requests.at(-1)).toContain("may have happened anyway");
    } finally {
      await harness.close(ctx);
    }
  });

  it("claims nothing for a tool that is safe to run again", async () => {
    const { harness, main, started } = await open("reads");
    try {
      await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await started;
      await stop(harness, main);
      expect((await results(main))[0]).toContain("Tool reads was aborted");
    } finally {
      await harness.close(ctx);
    }
  });

  it("claims nothing for a call still waiting for the owner's yes", async () => {
    const { harness, main } = await open("asks");
    try {
      await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await expect
        .poll(async () =>
          (await harness.inspect(ctx)).tasks.some(
            ({ record }) => record.kind === "pi.tool" && record.state.status === "sleeping",
          ),
        )
        .toBe(true);
      await stop(harness, main);
      expect((await results(main))[0]).toContain("Tool asks was aborted");
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("a tool call a parent stops on its worker", () => {
  const stops = ["stop_cobot_run", { name: "Scout" }] as const;
  const redirects = [
    "message_cobot",
    { name: "Scout", text: "other work", mode: "redirect", expectedAssignmentId: "A" },
  ] as const;

  it.each([
    ["a Stop", stops, "acts", true],
    ["a Redirect", redirects, "acts", true],
    ["a Stop", stops, "reads", false],
  ] as const)("%s says what may have gone through (%#)", async (_what, call, tool, unknown) => {
    const { harness, started, profiles } = await open(tool, call);
    try {
      const parentId = await harness.commit(
        (tx) =>
          createBot(
            tx,
            { kind: "bot", name: "Porter", profile: "default", createdBy: "owner" },
            profiles,
          ),
        ctx,
      );
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            parentId,
            { name: "Scout", purpose: "Study notes", profile: "default" },
            profiles,
          ),
        ctx,
      );
      const parent = (await harness.conversation(parentId, ctx))!;
      const worker = (await harness.conversation(workerId, ctx))!;
      await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${parentId}:work`,
              sender: "Porter",
              text: "use the tool",
              hop: 1,
              destination: {
                kind: BOT_REPLY_KIND,
                conversationId: parentId,
                name: "Scout",
                hop: 1,
              },
              assignmentId: "A",
            },
            Date.now(),
          ),
        ctx,
      );
      await started;
      await (
        await parent.submit({ type: "input", content: "call it off", requestId: "web:1" }, ctx)
      ).wait(ctx);
      const [said] = await results(parent);
      expect(said).toContain("Cancelled assignment IDs: A.");
      if (unknown) {
        expect(said).toContain(`in the middle of using ${tool}`);
        expect((await results(worker))[0]).toContain("may have happened anyway");
      } else {
        expect(said).not.toContain("in the middle of using");
      }
    } finally {
      await harness.close(ctx);
    }
  });
});
