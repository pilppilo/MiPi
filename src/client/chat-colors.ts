/**
 * Which color goes where (MIPI-226). An open chat takes its bot's, or MiPi's if the owner chose that; everything
 * outside a chat takes MiPi's. The colors reach the styles as `--bot-*` variables (`styles.css` makes the accents from
 * them): MiPi's on the page, a chat's on the chat. What a chat draws outside itself, on `document.body` (a sheet, a
 * menu, a held message), inherits the page's, so it takes the chat's hue from `ChatHueContext` instead.
 */
import { createContext, type CSSProperties, useContext, useLayoutEffect } from "react";
import type { BotLook, ConversationSummary } from "../protocol.ts";
import { colorsOf, JADE } from "./bot-colors.ts";
import { defaultLook } from "./marks.tsx";

type Marks = ReadonlyMap<number, BotLook>;

/** MiPi's hue now: jade until the owner picks another. */
export const mipiHue = (conversations: readonly ConversationSummary[], marks: Marks): number =>
  marks.get(conversations.find(({ kind }) => kind === "main")?.id ?? -1)?.hue ?? JADE;

/** The purpose bot a chat belongs to, or undefined for MiPi's. A cobot's chat, and a helper's, follow the bot they work for. */
function botOf(
  conversations: readonly ConversationSummary[],
  id: number | undefined,
): ConversationSummary | undefined {
  const byId = new Map(conversations.map((summary) => [summary.id, summary]));
  const seen = new Set<number>();
  let summary = id === undefined ? undefined : byId.get(id);
  while (summary !== undefined && !seen.has(summary.id)) {
    if (summary.kind === "bot") return summary;
    seen.add(summary.id);
    const worksFor: number | undefined = summary.owner?.conversationId ?? summary.bot;
    summary = worksFor === undefined ? undefined : byId.get(worksFor);
  }
  return undefined;
}

/**
 * A chat's hue: its bot's, unless the owner gave that bot's chat MiPi's color. A side chat, or a chat that belongs to no
 * bot, has MiPi's.
 */
export function chatHue(
  conversations: readonly ConversationSummary[],
  marks: Marks,
  id: number | undefined,
): number {
  const bot = botOf(conversations, id);
  const look = bot === undefined ? undefined : (marks.get(bot.id) ?? defaultLook(bot));
  return look === undefined || look.chatColor === "mipi" ? mipiHue(conversations, marks) : look.hue;
}

/** The hue of a bot's messages in another chat (MIPI-253): always its own, whatever color its chat has. */
export function senderHue(
  conversations: readonly ConversationSummary[],
  marks: Marks,
  id: number,
): number {
  const bot = botOf(conversations, id);
  return bot === undefined
    ? mipiHue(conversations, marks)
    : (marks.get(bot.id) ?? defaultLook(bot)).hue;
}

const colorVariables = (hue: number): Readonly<Record<`--bot-${string}`, string>> => {
  const { bubble, action, ink, textOnLight } = colorsOf(hue);
  return {
    "--bot-bubble": bubble,
    "--bot-action": action,
    "--bot-ink": ink,
    "--bot-text-on-light": textOnLight,
  };
};

/** What an element takes to have a hue's colors, and all inside it; nothing without a hue, so the page's stay. */
export const botColorProps = (
  hue: number | undefined,
): { readonly "data-bot-colors"?: ""; readonly style?: CSSProperties } =>
  hue === undefined ? {} : { "data-bot-colors": "", style: colorVariables(hue) as CSSProperties };

/** The open chat's hue, for what it draws outside itself; undefined outside a chat. */
export const ChatHueContext = createContext<number | undefined>(undefined);

/** For the outermost element of anything drawn on `document.body`. */
export const useBotColors = (): ReturnType<typeof botColorProps> =>
  botColorProps(useContext(ChatHueContext));

/** Gives the page MiPi's color while the session is shown, before it is painted; jade again after it. */
export function usePageColors(hue: number): void {
  useLayoutEffect(() => {
    const { style } = document.documentElement;
    const variables = Object.entries(colorVariables(hue));
    for (const [name, value] of variables) style.setProperty(name, value);
    return () => {
      for (const [name] of variables) style.removeProperty(name);
    };
  }, [hue]);
}
