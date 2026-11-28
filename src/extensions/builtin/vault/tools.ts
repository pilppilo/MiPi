import { awaitApproval, EXPIRED_TEXT } from "../../../agent/approvals.ts";
import type { Context } from "../../../agent/pi/context.ts";
import type {
  ApprovalDescribeContext,
  CallArguments,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "../../../agent/pi/durable.ts";
import { map, obj, oneOf, opt, str } from "../../../agent/pi/schema.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import {
  askFacts,
  MAX_REQUEST_BODY,
  resolveBotId,
  type SecretCall,
  vaultOf,
} from "../../../agent/vault.ts";
import { fencedResponse } from "./fenced.ts";

const READ_METHODS = ["GET", "HEAD"] as const;
const CHANGE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;

const requestParameters = {
  secretId: str({ description: "The secret ID from vault_list" }),
  url: str({ description: "The full HTTPS address on a host this secret allows" }),
  headers: opt(
    map(str(), { description: "Additional request headers. MiPi attaches the secret." }),
  ),
};

function toolText(text: string, isError = false): ToolExecutionResult {
  return { output: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

export const vaultListTool: ToolRegistration = {
  name: "vault_list",
  description:
    "List the vault secrets available to this bot, including their IDs, names and allowed hosts.",
  parameters: obj({}),
  replay: "safe",
  execute: async (_args, api, context) => {
    const vault = vaultOf(api.registry);
    const botId = await api.commit((tx) => resolveBotId(tx, api.conversationId), context);
    const now = api.now();
    const secrets = vault
      .listBotSecrets()
      .flatMap(({ id, name, category, policy }) =>
        botId !== undefined &&
        policy.bots.includes(botId) &&
        policy.botAccess !== "none" &&
        (policy.expiresAt === undefined || policy.expiresAt > now)
          ? [{ id, name, category, hosts: policy.hosts }]
          : [],
      );
    const text = JSON.stringify(secrets);
    const lock = vault.lock;
    return toolText(
      lock.state === "locked" ? `The vault is locked: ${lock.reason}\n${text}` : text,
    );
  },
};

function describeRequest(args: CallArguments, context?: ApprovalDescribeContext) {
  const id = args["secretId"];
  const name = (typeof id === "string" ? context?.secretName?.(id) : undefined) ?? "secret";
  const method = typeof args["method"] === "string" ? args["method"] : "GET";
  const url = typeof args["url"] === "string" ? URL.parse(args["url"]) : null;
  return {
    summary: `Use ${name} for ${method} ${url === null ? "the requested address" : url.host + url.pathname}`,
    reason: "This request needs your approval to use a vault secret.",
  };
}

type RequestArguments = Omit<SecretCall, "intent" | "method"> & { readonly method?: string };

async function useSecret(call: SecretCall, tool: string, api: ToolExecutionApi, context: Context) {
  const vault = vaultOf(api.registry);
  const audit = { conversationId: api.conversationId, tool };
  let approved = false;
  if (api.wake !== undefined) {
    const step = await awaitApproval(api, context);
    switch (step.kind) {
      case "approved":
        approved = true;
        break;
      case "refused":
        await vault.recordDenied(
          call,
          audit,
          step.reason === "denied" ? "Denied by the owner." : EXPIRED_TEXT,
        );
        return step.result;
      case "park":
        return step.park;
      default: {
        const _: never = step;
        throw new Error("Unknown approval step");
      }
    }
  }
  const caller = await api.commit(
    async (tx) => ({
      ...audit,
      botId: await resolveBotId(tx, api.conversationId),
      facts: await askFacts(tx, api.registry, api.conversationId, api.callId),
      ownHosts: [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
    }),
    context,
  );
  const result = await vault.fetchWithSecret(call, caller, { approved });
  switch (result.kind) {
    case "refused":
      return toolText(`Vault request refused: ${result.reason}`, true);
    case "failed":
      return toolText(`Vault request failed: ${result.reason}`, true);
    case "ask": {
      const step = await awaitApproval(api, context);
      if (step.kind === "park") return step.park;
      throw new Error("The owner's approval could not be requested.");
    }
    case "response":
      return fencedResponse(result);
    default: {
      const _: never = result;
      throw new Error("Unknown vault request result");
    }
  }
}

export const secretGetTool: ToolRegistration = {
  name: "secret_get",
  description:
    "Use a vault secret to send a GET or HEAD request to an allowed site. MiPi attaches the secret and returns the response. The owner may need to approve.",
  parameters: obj({ ...requestParameters, method: opt(oneOf(READ_METHODS)) }),
  replay: "safe",
  approval: { kind: "self", describe: describeRequest, hideArguments: true },
  execute: (args, api, context) => {
    const request = args as RequestArguments;
    return useSecret(
      { ...request, intent: "read", method: request.method ?? "GET" },
      "secret_get",
      api,
      context,
    );
  },
};

export const secretRequestTool: ToolRegistration = {
  name: "secret_request",
  description:
    "Use a vault secret to send a POST, PUT, PATCH or DELETE request to an allowed site. The owner must approve each request.",
  parameters: obj({
    ...requestParameters,
    method: oneOf(CHANGE_METHODS),
    body: opt(str({ maxLength: MAX_REQUEST_BODY })),
  }),
  replay: "unsafe",
  writesOutside: true,
  approval: { kind: "self", describe: describeRequest, hideArguments: true },
  execute: (args, api, context) =>
    useSecret(
      { ...(args as Omit<SecretCall, "intent">), intent: "change" },
      "secret_request",
      api,
      context,
    ),
};
