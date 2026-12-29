/**
 * MIPI-246, second part: what another bot changed for a reminder is told to the owner exactly once, with MiPi's own
 * message when that bot's answer gets there, and at once when it doesn't.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { archiveBot } from "../src/agent/archive.ts";
import { isTelegramChange } from "../src/doors/telegram/channel.ts";
import { abortConversation } from "../src/agent/pi/durable.ts";
import { BotReplies } from "../src/agent/bot-messages.ts";
import { expectProactive, Proactive } from "../src/agent/proactive.ts";
import { bumpWorkerEpoch } from "../src/agent/worker-epochs.ts";
import { replyWaitingFor } from "../src/agent/worker-control.ts";
import { RunChanges } from "../src/agent/run-changes.ts";
import { readChangeEntry } from "../src/lib/change-line.ts";
import { RUN_CHANGES_KIND } from "../src/protocol.ts";
import { CHAT, change, hand, type TwoBots, twoBots } from "./helpers/two-bots.ts";

const TELEGRAM = { kind: "telegram", chatId: CHAT };

/** A reminder of a chat's comes due, as the reminders admit it. */
async function admitReminder(
  agent: TwoBots,
  text: string,
  where: "telegram" | "web",
  id: ConversationId = agent.mipi,
) {
  const chat = await agent.chat(id);
  const requestId = `sched:${text}`;
  await agent.harness.commit(async (tx) => {
    const submissionId = await chat.admit(tx, {
      type: "input",
      requestId,
      content: text,
      whenBusy: "steer",
    });
    await expectProactive(
      tx,
      {
        submissionId,
        sourceId: requestId,
        instruction: text,
        conversationId: id,
        destination: where === "telegram" ? TELEGRAM : { kind: "web", conversationId: Number(id) },
      },
      Date.now(),
    );
  }, ctx);
}

/** The same for MiPi, and waits for all it leads to. */
async function remind(agent: TwoBots, text: string, where: "telegram" | "web") {
  await admitReminder(agent, text, where);
  await agent.settle();
}

/** What each chat's transcript says was changed, and whether it is under an answer. */
const lines = async (agent: TwoBots, id: ConversationId) =>
  (await (await agent.chat(id)).entries({ order: "ascending" }, 400, undefined, ctx)).items.flatMap(
    (entry) => {
      if (entry.kind !== RUN_CHANGES_KIND) return [];
      const { subject, changes, answer } = readChangeEntry(entry.data)!;
      return [
        {
          subject,
          made: changes.map(({ service, times }) => `${service} ${times}`),
          answered: answer !== undefined,
        },
      ];
    },
  );

const CLOUDFLARE = { subject: "cloudy", made: ["Cloudflare 1"] };

/** Told once in MiPi's chat, never in cloudy's, with nothing left to tell. */
async function expectOnce(agent: TwoBots, answered: boolean) {
  expect(await lines(agent, agent.mipi)).toEqual([{ ...CLOUDFLARE, answered }]);
  expect(await lines(agent, agent.cloudy)).toEqual([]);
  expect((await agent.harness.snapshot(RunChanges, ctx))?.changes ?? []).toEqual([]);
  // Another look tells nothing again.
  const before = await agent.telegram();
  await agent.settle();
  expect(await agent.telegram()).toEqual(before);
  expect(await lines(agent, agent.mipi)).toHaveLength(1);
}

const alone = (sent: readonly { text: string }[]) =>
  sent.filter(({ text }) => text === "cloudy made 1 change in Cloudflare.");

describe("cloudy answers", () => {
  const script = (last: string) => ({
    "check it": [[hand("CLEAN")], "NO_SEND"],
    CLEAN: [[change("Cloudflare")], "TIDIED"],
    TIDIED: [last],
  });

  it.each(["telegram", "web"] as const)("tells it with MiPi's message on %s", (where) =>
    twoBots(script("cloudy cleaned it up."), async (agent) => {
      await remind(agent, "check it", where);
      await expectOnce(agent, true);
      // As for a reminder's own answer (MIPI-241), the bot tells it: no line of its own.
      expect((await agent.telegram()).map(({ text }) => text)).toEqual(
        where === "telegram" ? ["cloudy cleaned it up."] : [],
      );
    }),
  );

  it.each(["telegram", "web"] as const)("still tells it when MiPi stays quiet, on %s", (where) =>
    twoBots(script("NO_SEND"), async (agent) => {
      await remind(agent, "check it", where);
      await expectOnce(agent, true);
      expect(alone(await agent.telegram())).toHaveLength(where === "telegram" ? 1 : 0);
    }),
  );

  it("still tells it when MiPi's own run fails", () =>
    twoBots(
      {
        ...script("FAIL"),
        TIDIED: ["FAIL", "FAIL", "FAIL", "FAIL", "FAIL", "FAIL"],
      },
      async (agent) => {
        await remind(agent, "check it", "telegram");
        await expectOnce(agent, false);
        const told = (await agent.telegram()).map(({ text }) => text).join("\n");
        expect(told.match(/1 change made in Cloudflare/g)).toHaveLength(1);
      },
    ));

  it("tells what MiPi then changed itself in the same line", () =>
    twoBots({ ...script(""), TIDIED: [[change("Plane")], "NO_SEND"] }, async (agent) => {
      await remind(agent, "check it", "telegram");
      expect((await agent.telegram()).map(({ text }) => text)).toEqual([
        "cloudy and MiPi made 1 change in Cloudflare, 1 in Plane.",
      ]);
    }));

  it("tells it when MiPi's run is stopped, or cloudy's answer never gets to MiPi", () =>
    twoBots(
      {
        "check it": [[hand("CLEAN")], "NO_SEND"],
        CLEAN: [[change("Cloudflare")], "TIDIED"],
        TIDIED: [[change("Careful")], "Done."],
      },
      async (agent) => {
        await agent.addPlug("Careful", agent.mipi, "ask");
        await remind(agent, "check it", "telegram");
        await agent.card();
        await abortConversation(await agent.chat(agent.mipi), ctx);
        await agent.settle();
        await expectOnce(agent, false);
        expect(alone(await agent.telegram())).toHaveLength(1);
      },
    ));

  it("keeps it through a held answer and a restart, and tells it when a Stop drops that answer", () =>
    twoBots(
      {
        ...script("cloudy cleaned it up."),
        "stop cloudy": [[["stop_bot_run", { name: "cloudy", all: true }]], "Stopped."],
      },
      async (agent) => {
        // Bot work is switched off as cloudy finishes: its answer waits.
        agent.hooks.onAnswer = async (text) => {
          if (text !== "TIDIED") return;
          await agent.harness.commit(async (tx) => {
            (await tx.doc(Proactive)).limit = 0;
          }, ctx);
        };
        await expect(remind(agent, "check it", "telegram")).rejects.toThrow("never finished");
        const replies = async () => (await agent.harness.snapshot(BotReplies, ctx))?.pending ?? [];
        expect(await replies()).toHaveLength(1);
        expect(await lines(agent, agent.mipi)).toEqual([]);
        await agent.restart();
        expect(await replies()).toHaveLength(1);
        await agent.say("stop cloudy");
        expect(await replies()).toEqual([]);
        expect(await agent.said(agent.mipi)).not.toContain("cloudy cleaned it up.");
        await expectOnce(agent, false);
        expect(alone(await agent.telegram())).toHaveLength(1);
      },
    ));
});

describe("a Stop while cloudy's answer is held", () => {
  it.each(["switched off", "at its cap"])(
    "tells it at once, with bot work %s and another held answer before it",
    (how) =>
      twoBots(
        {
          "check it": [[hand("CLEAN")], "NO_SEND"],
          CLEAN: [[change("Cloudflare")], "TIDIED"],
          "stop cloudy": [[["stop_bot_run", { name: "cloudy", all: true }]], "Stopped."],
        },
        async (agent) => {
          agent.hooks.onAnswer = async (text) => {
            if (text !== "TIDIED") return;
            await agent.harness.commit(async (tx) => {
              const state = await tx.doc(Proactive);
              state.limit = how === "switched off" ? 0 : state.cap!.count;
            }, ctx);
          };
          await expect(remind(agent, "check it", "telegram")).rejects.toThrow("never finished");
          const held = {
            id: "held",
            target: Number(agent.mipi),
            name: "Garden",
            text: "Later.",
            hop: 1,
          };
          await agent.harness.commit(async (tx) => {
            const replies = await tx.doc(BotReplies);
            replies.pending = [held, ...replies.pending];
          }, ctx);
          // The outbox's own commit wakes the Telegram door in the agent (`isTelegramChange`), so the line goes out now.
          let wokeTelegram = 0;
          agent.harness.observeCommits({
            advance: (publication) => {
              if (isTelegramChange(publication)) wokeTelegram++;
            },
            end() {},
          });
          // Nothing in the test looks again: the Stop itself has to make MiPi do it.
          const chat = await agent.chat(agent.mipi);
          await chat.submit({ type: "input", requestId: "web:stop", content: "stop cloudy" }, ctx);
          await expect.poll(async () => alone(await agent.telegram()).length).toBe(1);
          expect(wokeTelegram).toBe(1);
          const left = (await agent.harness.snapshot(BotReplies, ctx))!.pending;
          expect(left.map(({ id }) => id)).toEqual(["held"]);
          expect(await lines(agent, agent.mipi)).toEqual([{ ...CLOUDFLARE, answered: false }]);
        },
      ),
  );

  it("tells it at once too when the bot it is for is archived", () =>
    twoBots({}, async (agent) => {
      await agent.harness.commit(async (tx) => {
        (await tx.doc(Proactive)).limit = 0;
        (await tx.doc(BotReplies)).pending = [
          {
            id: "for-cloudy",
            target: Number(agent.cloudy),
            name: "Helper",
            text: "Later.",
            hop: 1,
            ownerReply: TELEGRAM,
            changes: [
              { call: 1, service: "Cloudflare", tool: "x", outcome: "changed", by: "cloudy" },
            ],
          },
        ];
      }, ctx);
      await agent.settle().catch(() => {});
      expect(await agent.telegram()).toEqual([]);
      await agent.harness.commit((tx) => archiveBot(tx, agent.cloudy, Date.now()), ctx);
      await expect.poll(async () => alone(await agent.telegram()).length).toBe(1);
      expect((await agent.harness.snapshot(BotReplies, ctx))!.pending).toEqual([]);
    }));

  it("doesn't count the dropped answer as open work", () =>
    twoBots({}, async (agent) => {
      await agent.harness.commit(async (tx) => {
        await bumpWorkerEpoch(tx, agent.cloudy, agent.mipi);
        (await tx.doc(BotReplies)).pending = [
          {
            id: "dropped",
            target: Number(agent.mipi),
            name: "cloudy",
            text: "Old.",
            hop: 1,
            from: Number(agent.cloudy),
            assignmentEpoch: 0,
            changes: [
              { call: 1, service: "Cloudflare", tool: "x", outcome: "changed", by: "cloudy" },
            ],
          },
        ];
        expect(await replyWaitingFor(tx, agent.mipi)).toBe(false);
      }, ctx);
    }));
});

describe("runs that several chats share", () => {
  it("never puts the owner's line in the notice MiPi gets, and tells it once", () =>
    twoBots(
      {
        "ask cloudy": [[hand("CLEAN")], "Asked."],
        CLEAN: [[change("Careful")], "Done."],
        "tidy up": [[change("Cloudflare")], ...Array.from({ length: 8 }, () => "FAIL")],
        "The bot": ["I'll tell you."],
      },
      async (agent) => {
        await agent.addPlug("Careful", agent.cloudy, "ask");
        await agent.say("ask cloudy");
        await agent.card();
        // Cloudy's own reminder joins the run that works for MiPi.
        await admitReminder(agent, "tidy up", "telegram", agent.cloudy);
        await agent.decide("approve");
        const { items } = await (
          await agent.chat(agent.mipi)
        ).entries({ order: "ascending" }, 400, undefined, ctx);
        const read = JSON.stringify(items.map(({ model }) => model));
        expect(read).toContain("The bot couldn't answer");
        expect(read).not.toMatch(/change made|changes made/);
        const told = (await agent.telegram()).map(({ text }) => text).join("\n");
        expect(told.match(/1 change made in Cloudflare/g)).toHaveLength(1);
        expect(await lines(agent, agent.mipi)).toEqual([]);
        expect(await lines(agent, agent.cloudy)).toHaveLength(1);
      },
    ));

  it("tells each change where its own reminder was set, also when both are settled together", () =>
    twoBots(
      {
        "from telegram": [[hand("ALPHA")], "NO_SEND"],
        "from the web": [[hand("BETA")], "NO_SEND"],
        ALPHA: [[change("Cloudflare", "alpha")], "NO_SEND"],
        BETA: [[change("Second", "beta")], "NO_SEND"],
      },
      async (agent) => {
        await agent.addPlug("Second", agent.cloudy);
        agent.stopSettling();
        await admitReminder(agent, "from telegram", "telegram");
        await agent.harness.waitForIdle(ctx);
        await admitReminder(agent, "from the web", "web");
        await agent.harness.waitForIdle(ctx);
        expect(agent.changed).toHaveLength(2);
        await agent.restart();
        await agent.settle();
        expect((await agent.telegram()).map(({ text }) => text)).toEqual([
          "cloudy made 1 change in Cloudflare.",
        ]);
        expect((await lines(agent, agent.mipi)).map(({ made }) => made)).toEqual([
          ["Cloudflare 1"],
          ["Second 1"],
        ]);
      },
    ));

  it("splits what two failed runs changed the same way", () =>
    twoBots(
      {
        "from telegram": [[hand("ALPHA")], "NO_SEND"],
        "from the web": [[hand("BETA")], "NO_SEND"],
        ALPHA: [[change("Cloudflare", "alpha")], ...Array.from({ length: 8 }, () => "FAIL")],
        BETA: [[change("Second", "beta")], ...Array.from({ length: 8 }, () => "FAIL")],
        "The bot": ["NO_SEND"],
      },
      async (agent) => {
        await agent.addPlug("Second", agent.cloudy);
        agent.stopSettling();
        await admitReminder(agent, "from telegram", "telegram");
        await agent.harness.waitForIdle(ctx);
        await admitReminder(agent, "from the web", "web");
        await agent.harness.waitForIdle(ctx);
        await agent.restart();
        await agent.settle();
        expect(alone(await agent.telegram())).toHaveLength(1);
        expect((await lines(agent, agent.mipi)).map(({ made }) => made)).toEqual([
          ["Cloudflare 1"],
          ["Second 1"],
        ]);
      },
    ));
});

describe("no answer of cloudy's comes back", () => {
  it.each(["telegram", "web"] as const)("tells it at once after NO_SEND, on %s", (where) =>
    twoBots(
      { "check it": [[hand("CLEAN")], "NO_SEND"], CLEAN: [[change("Cloudflare")], "NO_SEND"] },
      async (agent) => {
        await remind(agent, "check it", where);
        await expectOnce(agent, false);
        expect(alone(await agent.telegram())).toHaveLength(where === "telegram" ? 1 : 0);
      },
    ),
  );

  it("tells it once when cloudy fails, or runs out of rounds, beside the notice MiPi gets", async () => {
    for (const rest of [
      Array.from({ length: 8 }, () => "FAIL"),
      Array.from({ length: 30 }, () => [["plug_list"]] as const),
    ]) {
      await twoBots(
        {
          "check it": [[hand("CLEAN")], "NO_SEND"],
          CLEAN: [[change("Cloudflare")], ...rest],
          "The bot": ["NO_SEND"],
        },
        async (agent) => {
          await remind(agent, "check it", "telegram");
          await expectOnce(agent, false);
          expect(alone(await agent.telegram())).toHaveLength(1);
        },
      );
    }
  });

  it("tells it when the work is stopped, by the owner or by MiPi", async () => {
    for (const how of ["owner", "mipi"]) {
      await twoBots(
        {
          "check it": [[hand("CLEAN")], "NO_SEND"],
          CLEAN: [[change("Cloudflare")], [change("Careful")], "TIDIED"],
          "stop cloudy": [[["stop_bot_run", { name: "cloudy", all: true }]], "Stopped."],
        },
        async (agent) => {
          await agent.addPlug("Careful", agent.cloudy, "ask");
          await remind(agent, "check it", "telegram");
          await agent.card();
          if (how === "owner") await abortConversation(await agent.chat(agent.cloudy), ctx);
          else await agent.say("stop cloudy");
          await agent.settle();
          await expectOnce(agent, false);
          expect(alone(await agent.telegram())).toHaveLength(1);
        },
      );
    }
  });
});

it("says nothing for work the owner started live", () =>
  twoBots(
    { "do it": [[hand("CLEAN")], "Asked."], CLEAN: [[change("Cloudflare")], "NO_SEND"] },
    async (agent) => {
      await agent.say("do it", "tg");
      expect(agent.changed).toHaveLength(1);
      expect(await lines(agent, agent.mipi)).toEqual([]);
      expect((await agent.telegram()).map(({ text }) => text).join()).not.toContain("change");
    },
  ));
