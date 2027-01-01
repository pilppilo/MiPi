/**
 * Which piece of work a chat is on (MIPI-282), seen in what it decides: MiPi's plan stays while cloudy does a part of it
 * and while the answer is on its way, and no other work brings it back.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { abortArchived, archiveBot, restoreBot } from "../src/agent/archive.ts";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { handingOut, HandedWork, runWork } from "../src/agent/chat-work.ts";
import { RunControl } from "../src/agent/run-control.ts";
import {
  beginWorkerControl,
  replacementOf,
  WorkerControlDoc,
} from "../src/agent/worker-control.ts";
import { readWork, type WorkState, WorkerWatch } from "../src/agent/worker-status.ts";
import { PlanDoc } from "../src/extensions/builtin/plans/plan.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import type { PlanStepStatus } from "../src/protocol.ts";
import { type Call, change, hand, type TwoBots, twoBots } from "./helpers/two-bots.ts";

const plan = (...statuses: PlanStepStatus[]): Call => [
  "update_plan",
  { entries: statuses.map((status, at) => ({ content: `Step ${at + 1}`, status })) },
];

/** What of MiPi's plan the owner sees now: its steps' statuses. */
const shown = ({ harness, composition, mipi }: TwoBots) =>
  harness.commit(
    async (tx) =>
      (await readWork(tx, composition.connectors.summaries, new Set([mipi]))).plans[0]?.entries.map(
        ({ status }) => status,
      ),
    ctx,
  );

/** What is shown just before each answer of the script, by the answer. */
function lookAtAnswers(agent: TwoBots) {
  const seen: Record<string, readonly PlanStepStatus[] | undefined> = {};
  agent.hooks.onAnswer = async (text) => {
    seen[text] = await shown(agent);
  };
  return seen;
}

const OPEN = ["in_progress", "pending"] as const;

describe("the work a chat is on", () => {
  it("goes on in the bot it was handed to and in the run that reads the answer, as often as that repeats", () =>
    twoBots(
      {
        "Compare them": [[plan(...OPEN), hand("Read the prices")], "I asked cloudy."],
        "Read the prices": ["Prices: 1 and 2."],
        "Prices: 1 and 2.": [[hand("Check the second")], "Cloudy checks one."],
        "Check the second": ["Second is right."],
        "Second is right.": [[plan("completed", "completed")], "Take the first."],
        "Something else": ["Sure."],
      },
      async (agent) => {
        const seen = lookAtAnswers(agent);
        const frames: WorkState[] = [];
        const { summaries } = agent.composition.connectors;
        const chats = new Set<number>([agent.mipi]);
        const watch = new WorkerWatch({
          read: () => agent.harness.commit((tx) => readWork(tx, summaries, chats), ctx),
          watched: () => true,
          onList: (work) => frames.push(work),
          report: (error) => {
            throw error;
          },
          summaryKinds: summaries.docKinds,
          open: () => chats,
        });
        agent.harness.observeCommits({
          advance: (commit) => void watch.observe(commit),
          end: () => {},
        });
        await agent.say("Compare them");
        expect(seen).toEqual({
          "I asked cloudy.": OPEN,
          "Prices: 1 and 2.": OPEN,
          "Cloudy checks one.": OPEN,
          "Second is right.": OPEN,
          "Take the first.": ["completed", "completed"],
        });
        expect(await shown(agent)).toBeUndefined();
        await expect.poll(() => frames.at(-1)?.plans.length).toBe(0);
        // In an open tab it came once and went once: no blink between a bot's end and its answer being read.
        const there = frames.map(({ plans }) => plans.length > 0);
        expect(there.slice(there.indexOf(true), there.lastIndexOf(true) + 1)).not.toContain(false);
        await agent.say("Something else");
        expect(seen["Sure."]).toBeUndefined();
      },
    ));

  it("isn't other work that also goes to a bot, or a message sent once it is over", () =>
    twoBots(
      {
        "Compare them": [[plan(...OPEN)], "Shall I go on?"],
        "Weather?": [[hand("Look at the sky")], "I asked."],
        "Look at the sky": ["Blue."],
        "Blue.": ["It is nice."],
        "Go on": [[plan("completed", "in_progress")], "Going on."],
      },
      async (agent) => {
        const seen = lookAtAnswers(agent);
        await agent.say("Compare them");
        await agent.say("Weather?");
        await agent.say("Weather?", "sched");
        expect(seen).toEqual({
          "Shall I go on?": OPEN,
          "I asked.": undefined,
          "Blue.": undefined,
          "It is nice.": undefined,
        });
        await agent.say("Go on");
        expect(seen["Going on."]).toEqual(["completed", "in_progress"]);
      },
    ));

  it("still goes on while an answer waits, through a restart, and is over once it was read", () =>
    twoBots(
      {
        "Compare them": [[plan(...OPEN), hand("Read the prices")], "I asked cloudy."],
        "Read the prices": ["Prices: 1 and 2."],
        "Prices: 1 and 2.": ["Take the first."],
        "Weather?": [[hand("Look at the sky")], "I asked."],
        "Look at the sky": ["Blue."],
      },
      async (agent) => {
        const seen = lookAtAnswers(agent);
        agent.stopSettling();
        const mipi = await agent.chat(agent.mipi);
        await mipi.submit({ type: "input", requestId: "web:a", content: "Compare them" }, ctx);
        await expect.poll(() => Object.keys(seen)).toContain("Prices: 1 and 2.");
        await agent.harness.waitForIdle(ctx);
        expect(await shown(agent)).toEqual(OPEN);
        await agent.restart();
        await agent.settle();
        expect(seen["Take the first."]).toEqual(OPEN);
        expect(await shown(agent)).toBeUndefined();
        // What is over is dropped with the next handover, so the document stays small.
        await agent.say("Weather?");
        const handed = (await agent.harness.snapshot(HandedWork, agent.mipi, ctx))!.handed;
        expect(Object.keys(handed)).toHaveLength(1);
      },
    ));

  it.each([
    [
      "the bot that had it is stopped",
      (control: RunControl, { chat, cloudy }: TwoBots) =>
        chat(cloudy).then((bot) => control.stop(bot, "stop-1")),
    ],
    [
      "what the chat gave the bot is stopped",
      (control: RunControl, { chat, cloudy, mipi }: TwoBots) =>
        chat(cloudy).then((bot) => control.stopWorker(bot, mipi, "stop-1")),
    ],
  ])("is over at once when %s", (_, stop) =>
    twoBots(
      {
        "Compare them": [[plan(...OPEN), hand("Read the prices")], "I asked cloudy."],
        "Read the prices": ["Prices: 1 and 2."],
      },
      async (agent) => {
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let reading = false;
        agent.hooks.onAnswer = async (text) => {
          if (text !== "Prices: 1 and 2.") return;
          reading = true;
          await held;
        };
        const mipi = await agent.chat(agent.mipi);
        const asked = await mipi.submit(
          { type: "input", requestId: "web:a", content: "Compare them" },
          ctx,
        );
        await asked.wait(ctx);
        await expect.poll(() => reading).toBe(true);
        expect(await shown(agent)).toEqual(OPEN);
        const control = new RunControl({
          harness: agent.harness,
          queue: new KeyedSerialQueue<number>(),
          origins: agent.composition.connectors.origins,
          arm: async () => {},
        });
        const stopping = stop(control, agent);
        await expect.poll(() => shown(agent)).toBeUndefined();
        release();
        await stopping;
        await agent.settle();
        expect(await shown(agent)).toBeUndefined();
      },
    ),
  );

  /** Cloudy's work waits on a card, so a later turn can still steer or redirect it. */
  const waiting = async (agent: TwoBots) => {
    await agent.addPlug("Careful", agent.cloudy, "ask");
    await agent.say("Compare them");
    await agent.card();
    const sent = (await agent.results(agent.mipi)).findLast(({ tool }) => tool === "message_bot")!;
    return /Assignment ID: ([\w-]+)/.exec(sent.text)![1]!;
  };
  const WAITS = {
    "Compare them": [[plan(...OPEN), hand("Read the prices")], "I asked cloudy."],
    "Read the prices": [[change("Careful")], "Prices: 1 and 2."],
    "Only the cheap ones": [[change("Careful")], "Cheap: 1."],
    "Prices: 1 and 2.": ["Take the first."],
    "Cheap: 1.": ["Take the cheap one."],
  } as const;

  it("goes on when a later turn redirects it: the replacement is for the same work", () =>
    twoBots({ ...WAITS }, async (agent) => {
      const seen = lookAtAnswers(agent);
      const expectedAssignmentId = await waiting(agent);
      agent.script["Skip the dear ones"] = [
        [hand("Only the cheap ones", { mode: "redirect", expectedAssignmentId })],
        "Told it.",
      ];
      await agent.say("Skip the dear ones");
      await agent.card();
      expect(await shown(agent)).toEqual(OPEN);
      await agent.decide("approve");
      expect(seen["Told it."]).toEqual(OPEN);
      expect(seen["Take the cheap one."]).toEqual(OPEN);
      expect(await shown(agent)).toBeUndefined();
    }));

  it("is both turns' once a later one steers it: that one's plan stays while the bot goes on too", () =>
    twoBots({ ...WAITS }, async (agent) => {
      const seen = lookAtAnswers(agent);
      const expectedAssignmentId = await waiting(agent);
      agent.script["Skip the dear ones"] = [
        [plan("in_progress"), hand("Only the cheap ones", { mode: "steer", expectedAssignmentId })],
        "Told it.",
      ];
      await agent.say("Skip the dear ones");
      expect(await shown(agent)).toEqual(["in_progress"]);
      const { handed } = (await agent.harness.snapshot(HandedWork, agent.mipi, ctx))!;
      expect(handed[expectedAssignmentId]!.work).toHaveLength(2);
      while ((await agent.cards()).refs.length > 0) await agent.decide("approve");
      expect(seen["Take the cheap one."]).toEqual(["in_progress"]);
      expect(await shown(agent)).toBeUndefined();
    }));

  it("is over at once when the bot is archived, also with a Redirect's new work still to start there", () =>
    twoBots({ ...WAITS }, async (agent) => {
      const expectedAssignmentId = await waiting(agent);
      const { harness, mipi, cloudy } = agent;
      // A Redirect that MiPi's pause, say, cut short: the new work waits in its record.
      await harness.commit(async (tx) => {
        const note = await handingOut(tx, mipi, expectedAssignmentId);
        const began = await beginWorkerControl(
          tx,
          {
            requestId: `bot:${mipi}:redirect`,
            kind: "redirect",
            parent: mipi,
            worker: cloudy,
            expectedAssignmentId,
            replacement: replacementOf("next", {
              sender: "MiPi",
              text: "Only the cheap ones",
              hop: 1,
              destination: { kind: BOT_REPLY_KIND, conversationId: mipi, name: "cloudy", hop: 1 },
            }),
          },
          Date.now(),
        );
        expect(began.kind).toBe("begun");
        await note("next", cloudy);
      }, ctx);
      expect(await shown(agent)).toEqual(OPEN);
      const archived = await harness.commit((tx) => archiveBot(tx, cloudy, Date.now()), ctx);
      expect(await shown(agent)).toBeUndefined();
      await abortArchived(harness, archived, ctx);
      await new RunControl({
        harness,
        queue: new KeyedSerialQueue<number>(),
        origins: agent.composition.connectors.origins,
        arm: async () => {},
      }).resume();
      // The new work was turned away, so restoring the bot doesn't bring it back.
      await harness.commit((tx) => restoreBot(tx, cloudy, agent.composition.profiles), ctx);
      const { records } = (await harness.snapshot(WorkerControlDoc, ctx))!;
      expect(records.at(-1)).toMatchObject({ phase: "done", skipped: "archived" });
      expect(await shown(agent)).toBeUndefined();
    }));

  it("still goes on while the answer of a bot archived since is on its way", () =>
    twoBots(
      {
        "Compare them": [[plan(...OPEN), hand("Read the prices")], "I asked cloudy."],
        "Read the prices": ["Prices: 1 and 2."],
        "Prices: 1 and 2.": ["Take the first."],
      },
      async (agent) => {
        const seen = lookAtAnswers(agent);
        agent.stopSettling();
        const mipi = await agent.chat(agent.mipi);
        await mipi.submit({ type: "input", requestId: "web:a", content: "Compare them" }, ctx);
        await expect.poll(() => Object.keys(seen)).toContain("Prices: 1 and 2.");
        await agent.harness.waitForIdle(ctx);
        await agent.harness.commit((tx) => archiveBot(tx, agent.cloudy, Date.now()), ctx);
        expect(await shown(agent)).toEqual(OPEN);
        await agent.restart();
        await agent.settle();
        expect(seen["Take the first."]).toEqual(OPEN);
        expect(await shown(agent)).toBeUndefined();
      },
    ));

  it("lets a bot read its plan back in the run that reads what it had handed on", () =>
    twoBots(
      {
        "Compare them": [[hand("Read the prices")], "I asked cloudy."],
        "Read the prices": [
          [plan(...OPEN)],
          [
            [
              "create_cobot",
              { name: "Counter", purpose: "Count", profile: "default", task: "Count them" },
            ],
          ],
          "Counting.",
        ],
        "Count them": ["There are 2."],
        "There are 2.": [[["update_plan", {}]], "Two."],
      },
      async (agent) => {
        await agent.say("Compare them");
        const read = (await agent.results(agent.cloudy)).at(-1)!;
        expect(read).toMatchObject({ tool: "update_plan", isError: false });
        expect(read.text).toContain("[~] Step 1");
      },
    ));

  it("is never taken to go on for a plan an older build wrote", () =>
    twoBots({ "Compare them": [[plan(...OPEN)], "Shall I go on?"] }, async (agent) => {
      agent.hooks.onAnswer = async () => {
        await agent.harness.commit(async (tx) => {
          expect(await runWork(tx, agent.mipi)).toHaveLength(1);
          delete (await tx.doc(PlanDoc, agent.mipi)).work;
        }, ctx);
        expect(await shown(agent)).toBeUndefined();
      };
      await agent.say("Compare them");
      expect(await agent.said(agent.mipi)).toContain("Shall I go on?");
    }));
});
