import type { MipiAgent } from "../agent/agent-do.ts";
import { logRefusedRequest } from "../agent/diag.ts";
import {
  InvalidClientCommand,
  isApprovalId,
  MAX_SECRET_AUDIT_ROWS,
  parseModelLookupRequest,
  parseProviderDiscoverRequest,
  parseProviderSetting,
  PROVIDER_ID,
  SECRET_ID,
  type BotSecretPatch,
  type NewBotSecret,
  HTTP_METHODS,
  type HttpMethod,
  type SecretAuditQuery,
  type VaultLoginSubmission,
} from "../protocol.ts";
import type { VaultChoiceKind, VaultResult } from "../lib/vault.ts";
import { fromBase64 } from "../lib/vault-key.ts";
import { isSameOriginBrowserRequest } from "./auth.ts";
import { readBounded } from "./body.ts";

const ROOT = "/api/vault";
const ITEMS = ROOT + "/items";
const APPROVAL_PATH = /^\/api\/vault\/approvals\/([^/]+)$/;
const ITEM_PATH = /^\/api\/vault\/items\/([^/]+)(\/audit)?$/;
const PROVIDER_PATH = /^\/api\/vault\/providers\/([^/]+)\/(key|test)$/;
/** Live model discovery (MIPI-93): a saved provider, or a draft from the add or edit form. */
const DISCOVER_PATH = ROOT + "/providers/discover";
/** A typed model ID's facts for the Add model page (MIPI-137): `POST { provider, modelId }`, read-only. */
const MODEL_LOOKUP_PATH = ROOT + "/providers/model-lookup";
/** Connecting a vault provider from the web Vault (MIPI-112): `POST` begin or finish, `DELETE` to disconnect. */
const STORE_SETUP_PATH = /^\/api\/vault\/stores\/([^/]+)\/setup$/;
/** Turning such a provider on or off from Settings (MIPI-114): `PUT { enabled }`. */
const STORE_ENABLED_PATH = /^\/api\/vault\/stores\/([^/]+)\/enabled$/;
/** What a connected provider offers to pick from in the Add secret form (MIPI-114): `GET`. */
const STORE_CHOICES_PATH = /^\/api\/vault\/stores\/([^/]+)\/choices$/;
const SETUP_FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;
const PERSONAL = ROOT + "/personal";
const PERSONAL_ITEMS = PERSONAL + "/items";
const PERSONAL_ITEM_PATH = /^\/api\/vault\/personal\/items\/([^/]+)(\/move)?$/;
const BODY_LIMIT = 32 * 1024;
const JSON_METHODS = new Set(["POST", "PUT", "PATCH"]);
const FAILURE_STATUS = { invalid: 400, missing: 404, locked: 409, unavailable: 503 } as const;

export const isVaultPath = (path: string): boolean => path === ROOT || path.startsWith(ROOT + "/");

export function withVaultHeaders(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  response.headers.append("Vary", "Origin, Sec-Fetch-Site");
  return response;
}

const error = (message: string, status: number, headers?: HeadersInit): Response =>
  Response.json({ error: message }, { status, headers });

function result<T>(reply: VaultResult<T>, status = 200): Response {
  if (!reply.ok) return error(reply.reason, FAILURE_STATUS[reply.kind]);
  return status === 204 ? new Response(null, { status }) : Response.json(reply.data, { status });
}

const methodNotAllowed = (allow: string): Response =>
  error("Method not allowed", 405, { Allow: allow });

function auditQuery(params: URLSearchParams): SecretAuditQuery | undefined {
  const query: { before?: number; limit?: number } = {};
  for (const [name, value] of params) {
    if (name !== "before" && name !== "limit") return undefined;
    if (query[name] !== undefined || !/^\d+$/.test(value)) return undefined;
    const number = Number(value);
    const max = name === "limit" ? MAX_SECRET_AUDIT_ROWS : Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(number) || number < (name === "limit" ? 1 : 0) || number > max) {
      return undefined;
    }
    query[name] = number;
  }
  return query;
}

/** A choices request's one parameter, `kind`, given once; anything else is refused, like `auditQuery`. */
function choicesKind(params: URLSearchParams): VaultChoiceKind | undefined {
  const entries = [...params];
  if (entries.length !== 1) return undefined;
  const [name, value] = entries[0]!;
  if (name !== "kind") return undefined;
  return value === "login" || value === "secret" ? value : undefined;
}

const TEXT_FIELDS = new Set(["category", "name", "value", "provider"]);

function secretPatch(input: unknown): BotSecretPatch | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const entries = Object.entries(input);
  if (entries.length === 0) return undefined;
  for (const [name, value] of entries) {
    if (name === "policy") continue;
    if (name === "hint" && value === null) continue;
    if (!(name === "hint" || TEXT_FIELDS.has(name)) || typeof value !== "string") return undefined;
  }
  return input as BotSecretPatch;
}

/** A setup request's fields: at most 16 strings of at most 1024 characters, under plain names. */
function setupFields(input: unknown): Record<string, string> | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const entries = Object.entries(input);
  if (entries.length > 16) return undefined;
  for (const [name, value] of entries) {
    if (!SETUP_FIELD_NAME.test(name) || typeof value !== "string" || value.length > 1024) {
      return undefined;
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/** `POST /api/vault/stores/:id/setup`: `{ step: "begin", fields }` or `{ step: "finish", fields, key }`. */
async function handleStoreSetup(
  method: string,
  id: string,
  input: unknown,
  agent: () => DurableObjectStub<MipiAgent>,
): Promise<Response> {
  if (!PROVIDER_ID.test(id)) return error("Invalid provider ID", 400);
  if (method === "DELETE") return result(await agent().vaultDisconnectProvider(id), 204);
  if (method !== "POST") return methodNotAllowed("POST, DELETE");
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return error("Invalid setup request", 400);
  }
  const { step, fields: rawFields, key, ...rest } = input as Record<string, unknown>;
  const fields = setupFields(rawFields);
  if (fields === undefined || Object.keys(rest).length > 0) {
    return error("Invalid setup request", 400);
  }
  if (step === "begin" && key === undefined) {
    return result(await agent().vaultBeginProviderSetup(id, fields));
  }
  if (step !== "finish" || typeof key !== "string") return error("Invalid setup request", 400);
  const derived = fromBase64(key);
  if (derived?.length !== 32) {
    derived?.fill(0);
    return error("The derived key must be 32 bytes, base64", 400);
  }
  return result(await agent().vaultFinishProviderSetup(id, fields, derived), 204);
}

/**
 * A login card's answer (MIPI-117): exactly
 * `{ action: "sign_in", login: { username, password, save, name?, access?, methods? } }`.
 * The values are only checked for shape here; the vault checks them, and no reason it gives quotes one.
 */
function loginSubmission(input: unknown): VaultLoginSubmission["login"] | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const { action: _action, login, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  if (login === null || typeof login !== "object" || Array.isArray(login)) return undefined;
  const { username, password, save, name, access, methods, ...extra } = login as Record<
    string,
    unknown
  >;
  if (
    Object.keys(extra).length > 0 ||
    typeof username !== "string" ||
    typeof password !== "string" ||
    typeof save !== "boolean" ||
    (name !== undefined && typeof name !== "string") ||
    (access !== undefined && access !== "first-use" && access !== "approve") ||
    (methods !== undefined &&
      (!Array.isArray(methods) ||
        methods.length > HTTP_METHODS.length ||
        !methods.every((method): method is HttpMethod => HTTP_METHODS.includes(method))))
  ) {
    return undefined;
  }
  return {
    username,
    password,
    save,
    ...(name === undefined ? {} : { name }),
    ...(access === undefined ? {} : { access }),
    ...(methods === undefined ? {} : { methods }),
  };
}

function newSecret(input: BotSecretPatch): input is NewBotSecret {
  return (
    input.category !== undefined &&
    input.name !== undefined &&
    input.value !== undefined &&
    input.policy !== undefined
  );
}

async function handlePersonal(
  method: string,
  path: string,
  input: unknown,
  agent: () => DurableObjectStub<MipiAgent>,
): Promise<Response> {
  if (path === PERSONAL + "/status")
    return method === "GET" ? result(await agent().vaultPersonalStatus()) : methodNotAllowed("GET");
  if (path === PERSONAL + "/keys")
    return method === "DELETE"
      ? result(await agent().vaultWipePersonalKeys(), 204)
      : methodNotAllowed("DELETE");
  if (path === PERSONAL_ITEMS)
    return method === "GET" ? result(await agent().vaultListPersonal()) : methodNotAllowed("GET");

  const match = PERSONAL_ITEM_PATH.exec(path);
  const id = match?.[1];
  if (id === undefined) return error("Not found", 404);
  if (!SECRET_ID.test(id)) return error("Invalid item ID", 400);
  if (match?.[2] !== undefined) {
    if (method !== "POST") return methodNotAllowed("POST");
    const patch = secretPatch(input);
    if (patch === undefined || !newSecret(patch)) {
      return error("Category, name, policy and value are required", 400);
    }
    return result(await agent().vaultMovePersonalLogin(id, patch), 201);
  }
  return method === "DELETE"
    ? result(await agent().vaultDeletePersonal(id), 204)
    : methodNotAllowed("DELETE");
}

export async function handleVault(
  request: Request,
  url: URL,
  agent: () => DurableObjectStub<MipiAgent>,
): Promise<Response> {
  const method = request.method;
  const provider = PROVIDER_PATH.exec(url.pathname);
  const hasBody = JSON_METHODS.has(method);
  if ((hasBody || method === "DELETE") && !isSameOriginBrowserRequest(request)) {
    logRefusedRequest("vault.csrf", request, 403, "Cross-origin vault mutation refused");
    return error("Cross-origin vault mutation refused", 403);
  }

  try {
    const personal = url.pathname === PERSONAL || url.pathname.startsWith(PERSONAL + "/");
    let input: unknown;
    if (hasBody) {
      const type = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (type !== "application/json") return error("Expected application/json", 415);
      const bytes = await readBounded(request, BODY_LIMIT);
      if (bytes === undefined) return error("Vault request is too large", 413);
      try {
        input = JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
        );
      } catch {
        return error("Expected a JSON body", 400);
      }
    }
    if (personal) return await handlePersonal(method, url.pathname, input, agent);
    const storeSetup = STORE_SETUP_PATH.exec(url.pathname);
    if (storeSetup !== null) return await handleStoreSetup(method, storeSetup[1]!, input, agent);
    const storeEnabled = STORE_ENABLED_PATH.exec(url.pathname);
    if (storeEnabled !== null) {
      const id = storeEnabled[1]!;
      if (!PROVIDER_ID.test(id)) return error("Invalid provider ID", 400);
      if (method !== "PUT") return methodNotAllowed("PUT");
      if (input === null || typeof input !== "object" || Array.isArray(input)) {
        return error("Invalid request", 400);
      }
      const { enabled, ...rest } = input as Record<string, unknown>;
      if (typeof enabled !== "boolean" || Object.keys(rest).length > 0) {
        return error("Expected { enabled: true | false }", 400);
      }
      return result(await agent().vaultSetProviderEnabled(id, enabled), 204);
    }
    const storeChoices = STORE_CHOICES_PATH.exec(url.pathname);
    if (storeChoices !== null) {
      const id = storeChoices[1]!;
      if (!PROVIDER_ID.test(id)) return error("Invalid provider ID", 400);
      if (method !== "GET") return methodNotAllowed("GET");
      const kind = choicesKind(url.searchParams);
      if (kind === undefined) return error("Expected ?kind=login or ?kind=secret only", 400);
      return result(await agent().vaultProviderChoices(id, kind));
    }
    if (url.pathname === MODEL_LOOKUP_PATH) {
      if (method !== "POST") return methodNotAllowed("POST");
      let lookup;
      try {
        lookup = parseModelLookupRequest(input);
      } catch (refused) {
        if (refused instanceof InvalidClientCommand) return error(refused.message, 400);
        throw refused;
      }
      // The model seam lives in the agent, as discovery's does: the Worker only checks the request's shape.
      return result(await agent().vaultLookupModel(lookup));
    }
    if (url.pathname === DISCOVER_PATH) {
      if (method !== "POST") return methodNotAllowed("POST");
      let discover;
      try {
        discover = parseProviderDiscoverRequest(input);
      } catch (refused) {
        // The shape's own words: they quote no value, the draft key least of all.
        return error(
          refused instanceof InvalidClientCommand ? refused.message : "Invalid discover request",
          400,
        );
      }
      return result(await agent().vaultDiscoverProviders(discover));
    }
    if (provider !== null) {
      const [, id, action] = provider;
      if (id === undefined || !PROVIDER_ID.test(id)) return error("Invalid provider ID", 400);
      if (action === "test" && method !== "POST") return methodNotAllowed("POST");
      if (action === "key" && method !== "PUT" && method !== "DELETE")
        return methodNotAllowed("PUT, DELETE");
      if (method === "DELETE") return result(await agent().vaultDeleteProviderKey(id), 204);
      if (input === null || typeof input !== "object" || Array.isArray(input))
        return error("Invalid provider request", 400);
      const fields = Object.entries(input);
      if (method === "PUT") {
        const { apiKey: value, expectedBaseUrl, expectedProvider } = Object.fromEntries(fields);
        if (
          fields.some(
            ([name]) => !["apiKey", "expectedBaseUrl", "expectedProvider"].includes(name),
          ) ||
          typeof value !== "string" ||
          (expectedBaseUrl !== undefined &&
            expectedBaseUrl !== null &&
            typeof expectedBaseUrl !== "string")
        )
          return error("Expected an API key", 400);
        let expected: ReturnType<typeof parseProviderSetting> | null | undefined;
        try {
          expected =
            expectedProvider === undefined || expectedProvider === null
              ? expectedProvider
              : parseProviderSetting(expectedProvider);
        } catch (refused) {
          return error(
            refused instanceof InvalidClientCommand ? refused.message : "Invalid expected provider",
            400,
          );
        }
        return result(
          await agent().vaultSaveProviderKey(id, value, expectedBaseUrl, expected),
          204,
        );
      }
      if (fields.length !== 0) return error("Expected an empty JSON object", 400);
      return result(await agent().vaultTestProvider(id));
    }

    const approvalId = APPROVAL_PATH.exec(url.pathname)?.[1];
    if (approvalId !== undefined) {
      if (method !== "POST") return methodNotAllowed("POST");
      if (!isApprovalId(approvalId)) return error("Invalid approval ID", 400);
      if (input === null || typeof input !== "object" || Array.isArray(input)) {
        return error("Invalid Vault approval submission", 400);
      }
      const { action, secret } = input as Record<string, unknown>;
      // A login card's answer (MIPI-117): the password reaches the agent only on this request.
      if (action === "sign_in") {
        const login = loginSubmission(input);
        if (login === undefined) {
          return error("A username, a password and whether to save it are required", 400);
        }
        return result(await agent().vaultAnswerLoginRequest(approvalId, { action, login }), 201);
      }
      const patch = secretPatch(secret);
      if (
        (action !== "save_and_continue" && action !== "save_locked") ||
        patch === undefined ||
        !newSecret(patch)
      ) {
        return error("Action, category, name, policy and value are required", 400);
      }
      return result(
        await agent().vaultAnswerSecretRequest(approvalId, { action, secret: patch }),
        201,
      );
    }

    const patch = secretPatch(input);
    if (hasBody && patch === undefined) return error("Invalid bot secret fields", 400);

    if (url.pathname === ITEMS) {
      if (method === "GET") return result(await agent().vaultListBotSecrets());
      if (method === "POST" && patch !== undefined) {
        return newSecret(patch)
          ? result(await agent().vaultCreateBotSecret(patch), 201)
          : error("Category, name, policy and value are required", 400);
      }
      return methodNotAllowed("GET, POST");
    }

    const match = ITEM_PATH.exec(url.pathname);
    const id = match?.[1];
    if (id === undefined) return error("Not found", 404);
    if (!SECRET_ID.test(id)) return error("Invalid secret ID", 400);
    if (match?.[2] !== undefined) {
      if (method !== "GET") return methodNotAllowed("GET");
      const query = auditQuery(url.searchParams);
      return query === undefined
        ? error("Invalid audit query", 400)
        : result(await agent().vaultReadAudit(id, query));
    }
    if (method === "DELETE") return result(await agent().vaultDeleteBotSecret(id), 204);
    if (method === "PATCH" && patch !== undefined) {
      return result(await agent().vaultUpdateBotSecret(id, patch));
    }
    return methodNotAllowed("PATCH, DELETE");
  } catch {
    // Runtime errors here may originate on a path that received a value.
    return error("The agent's vault is unavailable", 503);
  }
}
