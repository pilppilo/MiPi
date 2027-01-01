/**
 * Side model calls (COD-209): a request a part of the agent makes outside Pi Durable's runs, such as a title or the
 * memory pass. It goes to the conversation's own model (never another model picked on the side, since nobody chose
 * that one and it may cost what nobody agreed to), with the conversation's provider identity and no cache retention,
 * and its spend counts as the conversation's, in `pi.usage`, like Pi Durable's own requests. A tool makes one with
 * `askAside`, which is given the tool's api in place of the harness.
 */
import { observeSideResponse, observeToolResponse } from "./limits.ts";
import type { AssistantMessage, MutableModels } from "./pi/ai.ts";
import { BACKGROUND_CONTEXT, type Context } from "./pi/context.ts";
import {
  type ConversationId,
  type Harness,
  ProviderDoc,
  recordUsage,
  type ToolExecutionApi,
} from "./pi/durable.ts";
import { clampThinkingLevel } from "./pi/models.ts";

const context = BACKGROUND_CONTEXT;

/** The conversation's identity with the provider (OpenCode Go refuses a request without one), given if it has none. */
export async function providerSession(
  harness: Harness,
  conversationId: ConversationId,
): Promise<string> {
  return (
    (await harness.snapshot(ProviderDoc, conversationId, context))?.sessionId ??
    (await harness.commit(
      async (tx) => (await tx.doc(ProviderDoc, conversationId)).sessionId,
      context,
    ))
  );
}

/** The model a side call used. */
export type SideCallModel = { readonly provider: string; readonly id: string };

/** The key of a side call's spend among the conversation's models in `pi.usage`, as Pi Durable's own requests have it. */
export const usageKey = ({ provider, id }: SideCallModel): string => `${provider}/${id}`;

/**
 * Asks the conversation's model one user message. Resolves undefined when the conversation or its model is gone;
 * throws what the provider throws. The caller records `reply.usage` with Pi's `recordUsage` (`usageKey`), in the commit that uses the
 * reply, so the spend and what it bought are stored together.
 */
export async function sideCall(
  harness: Harness,
  models: MutableModels,
  conversationId: ConversationId,
  request: { readonly text: string; readonly maxTokens: number },
): Promise<
  | {
      readonly model: SideCallModel;
      readonly reply: AssistantMessage;
      readonly planLimited: boolean;
    }
  | undefined
> {
  const conversation = await harness.conversation(conversationId, context);
  const ref = (await conversation?.agent(context))?.model;
  const model = ref === undefined ? undefined : models.getModel(ref.provider, ref.modelId);
  if (model === undefined) return undefined;
  // The conversation's own identity with the provider, as Pi Durable sends with its requests: OpenCode Go refuses a
  // request without one. A conversation that has none yet gets it, as Pi Durable gives it before its next request.
  const sessionId = await providerSession(harness, conversationId);
  const reply = await models.completeSimple(
    model,
    {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: request.text }],
          timestamp: Date.now(),
        },
      ],
    },
    { maxTokens: request.maxTokens, cacheRetention: "none", sessionId },
  );
  const planLimited = (await observeSideResponse(harness, reply)) !== undefined;
  return { model, reply, planLimited };
}

/** One deadline for a tool's side request, beside whatever stops the tool itself. */
export const ASIDE_TIMEOUT_MS = 90_000;
/** Added to the answer's own allowance for a model that always thinks. */
export const THINKING_ROOM_TOKENS = 8192;

/**
 * Asks the calling conversation's model one message from inside a tool (MIPI-202), apart from the chat: with no tools
 * and nothing of the chat but what `text` holds. Its spend is recorded here, also when the answer is no use. Throws, in
 * words the bot can be shown, when there is no model or no answer.
 */
export async function askAside(
  api: ToolExecutionApi,
  callContext: Context,
  request: { readonly text: string; readonly maxTokens: number },
): Promise<{ readonly text: string; readonly cut: boolean }> {
  const { model: ref } = await api.agent(callContext);
  const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
  if (model === undefined) throw new Error("this chat's model isn't available");
  // As `providerSession`: written only for a conversation that has none yet.
  const sessionId =
    (await api.snapshot(ProviderDoc, api.conversationId, callContext))?.sessionId ??
    (await api.commit(
      async (tx) => (await tx.doc(ProviderDoc, api.conversationId)).sessionId,
      callContext,
    ));
  const deadline = AbortSignal.timeout(ASIDE_TIMEOUT_MS);
  const { abortSignal } = callContext;
  // As little thinking as the model allows. Where it can't be switched off, it takes its tokens from the same allowance.
  const thinking = clampThinkingLevel(model, "off");
  const maxTokens = request.maxTokens + (thinking === "off" ? 0 : THINKING_ROOM_TOKENS);
  /** Says what went wrong without the provider's own words, which can hold anything. */
  const failed = (detail: unknown): Error => {
    if (deadline.aborted) {
      return new Error(`the model gave no answer within ${ASIDE_TIMEOUT_MS / 1000} seconds`);
    }
    console.error("side-call.aside", String(detail));
    return new Error("the model request failed");
  };
  let reply: AssistantMessage;
  try {
    reply = await api.models.completeSimple(
      model,
      {
        messages: [
          { role: "user", content: [{ type: "text", text: request.text }], timestamp: api.now() },
        ],
      },
      {
        maxTokens: Math.min(maxTokens, model.maxTokens),
        ...(thinking === "off" ? {} : { reasoning: thinking }),
        cacheRetention: "none",
        sessionId,
        // Beside the chat's own requests on the same identity: it must not take the place of what they continue from.
        disableContinuation: true,
        signal: abortSignal === undefined ? deadline : AbortSignal.any([abortSignal, deadline]),
      },
    );
  } catch (error) {
    // Stopped by the owner: no failure, and nothing to log.
    if (abortSignal?.aborted === true) throw new Error("it was stopped");
    throw failed(error);
  }
  // Nothing more can be stored for a call that was stopped.
  if (abortSignal?.aborted === true) throw new Error("it was stopped");
  await observeToolResponse(api.registry, reply, api.now());
  await api.commit(
    (tx) => recordUsage(tx, api.conversationId, "models", usageKey(model), reply.usage),
    callContext,
  );
  const text = reply.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  switch (reply.stopReason) {
    case "stop":
    case "length":
      if (text === "") throw new Error("the model gave no answer");
      return { text, cut: reply.stopReason === "length" };
    default:
      throw failed(`${reply.stopReason}: ${reply.errorMessage ?? "no message"}`);
  }
}
