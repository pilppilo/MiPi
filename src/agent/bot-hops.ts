import { defineDoc, type Tx } from "./pi/durable.ts";

export const BOT_ORIGIN = {
  prefix: "bot",
  source: "bot",
  automated: true,
  authority: "external",
  // pi-ledger L8: transcript readers have no submission id.
  matchesTranscript: (text: string) => /^\[bot:[^\n]+\]\n<bot_message>\n/.test(text),
} as const;
export const BOT_HOP_LIMIT = 3;

/**
 * Whether a proactive input's source id is bot work: work handed to a bot, or a bot's answer to whoever asked. The run
 * cap is theirs alone (MIPI-213). Bot work is stored under its request id; a reminder under its task's id, no request
 * id, so it can't be looked up as an origin.
 */
export const isBotWork = (sourceId: string): boolean =>
  sourceId.startsWith(`${BOT_ORIGIN.prefix}:`);
export const BOT_REPLY_KIND = "bot";

/** pi-ledger L12: hops belong to submitted inputs, including across restart and mixed runs. */
export const BotHops = defineDoc<Record<string, number>>({
  kind: "app.bot-hops",
  scope: "session",
  version: 1,
  initial: () => ({}),
  checkpointWhen: () => true,
});

export async function maxBotHop(
  tx: Tx,
  inputs: readonly { readonly submissionId: number }[],
): Promise<number> {
  const hops = await tx.doc(BotHops);
  return inputs.reduce(
    (highest, { submissionId }) => Math.max(highest, hops[submissionId] ?? 0),
    0,
  );
}
