import { admitChecked } from "../../../agent/admission.ts";
/**
 * History search: `search_history` hands a question about earlier conversations to a subagent, which searches with
 * `search_conversations` and answers. Which conversations count is core's (`visibility.ts`).
 */
import { inheritOrigins } from "../../../agent/egress-lock.ts";
import {
  type HistoryMatch,
  messageText,
  searchConversations as searchVisible,
} from "../../../agent/history-search.ts";
import type { Context } from "../../../agent/pi/context.ts";
import type { AssistantMessage } from "../../../agent/pi/ai.ts";
import { obj, str } from "../../../agent/pi/schema.ts";
import {
  AssistantEntry,
  configure,
  type ConversationId,
  defineExtension,
  type ToolExecutionApi,
  type ToolRegistration,
} from "../../../agent/pi/durable.ts";
import { OWNER_SCOPE } from "../../../agent/visibility.ts";

export const SEARCH_CONVERSATIONS_TOOL_NAME = "search_conversations";
export const SEARCH_HISTORY_TOOL_NAME = "search_history";

const MAX_MATCHES = 20;
/** A turn that asked for a history search is never evidence: its answer came from an earlier search. */
const SKIPPED_TOOLS: ReadonlySet<string> = new Set([SEARCH_HISTORY_TOOL_NAME]);

export type ConversationMatch = Pick<
  HistoryMatch,
  "conversationId" | "entryId" | "role" | "snippet"
>;

/**
 * Case-insensitive substring search over ordinary turns in the owner's visible conversations (core's
 * `history-search.ts` over `visibility.ts`: not a subagent's, not an archived one). Every turn that invokes history
 * search is skipped, so search questions and answers derived from earlier searches never become evidence.
 */
export async function searchConversations(
  api: Pick<ToolExecutionApi, "commit">,
  term: string,
  context: Context,
): Promise<{
  readonly matches: readonly ConversationMatch[];
  readonly moreMatches: boolean;
  readonly scanLimitHit: boolean;
}> {
  const result = await searchVisible(api, term, context, {
    scope: OWNER_SCOPE,
    maxMatches: MAX_MATCHES,
    skipToolCalls: SKIPPED_TOOLS,
  });
  return {
    // The model needs where and what, not the highlight offsets the web app draws with.
    matches: result.matches.map(({ conversationId, entryId, role, snippet }) => ({
      conversationId,
      entryId,
      role,
      snippet,
    })),
    moreMatches: result.moreMatches,
    scanLimitHit: result.scanLimitHit,
  };
}

export const searchConversationsTool: ToolRegistration = {
  name: SEARCH_CONVERSATIONS_TOOL_NAME,
  description:
    "Find user and assistant messages containing a term in ordinary top-level conversation turns. " +
    `Case-insensitive substring match; returns at most ${MAX_MATCHES} matches with snippets.`,
  parameters: obj({
    term: str({ description: "Word or phrase to find, for example postgres" }),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const { term } = args as { term: string };
    const result = await searchConversations(api, term, context);
    // The egress lock (MIPI-119): a match can quote private data, so this chat holds what each matched chat holds.
    const matched = new Set(
      result.matches.map(({ conversationId }) => conversationId as ConversationId),
    );
    await api.commit((tx) => inheritOrigins(tx, api.conversationId, matched), context);
    return { output: [{ type: "text", text: JSON.stringify(result) }] };
  },
};

export const conversationSearchExtension = defineExtension({
  name: "conversation-search",
  tools: [searchConversationsTool],
});

/**
 * Delegates a history search to a subagent: a child conversation owned by this tool call, which searches with
 * `search_conversations` and answers. The parent receives only the answer, not the raw matches.
 */
export const searchHistoryTool: ToolRegistration = {
  name: SEARCH_HISTORY_TOOL_NAME,
  description:
    "Search ordinary conversation turns in this session to answer a question about earlier discussions. " +
    "A subagent searches the conversations and replies with a short answer that cites conversation IDs.",
  parameters: obj({
    question: str({ description: "What to find out from past conversations" }),
  }),
  // Safe to rerun after a crash: a rerun finds the child it created and the submission it made.
  replay: "safe",
  execute: async (args, api, context) => {
    const { question } = args as { question: string };
    const childId: ConversationId = await api.commit(async (tx) => {
      // Ownership is the durable record of the child, so a rerun reuses it instead of creating another.
      const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
      if (existing !== undefined) return existing.id;
      const child = await tx.createConversation({
        ownership: { kind: "task", taskId: api.taskId },
      });
      await configure(tx, child.id, {
        extensions: [conversationSearchExtension],
        tools: [searchConversationsTool],
      });
      return child.id;
    }, context);
    // A UI watching the parent sees the child in the call's details.
    await api.details({ conversationId: childId }, context);

    const child = await api.conversation(childId, context);
    if (child === undefined) throw new Error(`Search conversation ${childId} is missing`);
    const draft = {
      type: "input",
      content:
        `Answer this question using search_conversations: ${question}\n\n` +
        "Try a few relevant terms. Reply briefly, cite conversation IDs, and say so if nothing relevant was found.",
      // The task ID is stable across reruns, so a rerun gets back this submission.
      requestId: `search-history:${api.taskId}`,
    } as const;
    await api.commit((tx) => admitChecked(child, tx, draft), context);
    // Task conversation handles have no submission(id). Reacquire the wait handle by the same durable request ID.
    const submission = await child.submit(draft, context);
    const settled = await submission.wait(context);
    if (settled.status !== "done" || settled.type !== "input") {
      throw new Error(`History search did not answer: ${settled.status}`);
    }
    // The answer can quote what the search read: the parent takes on what its search chat holds (MIPI-119), in the
    // commit that reads the answer, before the model sees it.
    const answer = await api.commit(async (tx) => {
      await inheritOrigins(tx, api.conversationId, [childId]);
      return tx.entry(AssistantEntry, settled.answer);
    }, context);
    const text = messageText(answer?.model?.[0] as AssistantMessage | undefined);
    return {
      output: [{ type: "text", text }],
      details: { conversationId: childId },
    };
  },
};
