/**
 * What the official MCP client is given when MiPi registers with a service (MIPI-261). A registration's answer holds
 * credentials: the client secret, and the token and address that manage the registration (RFC 7591, RFC 7592). This
 * listens at the client's own door, around the real `registerClient`, so it holds whatever MiPi's code does before it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { register } from "../src/extensions/optional/plugs/sdk/oauth-client.ts";

/** Everything the client was given or made of it: arguments, answers with their headers, results and errors. */
const reached = vi.hoisted((): string[] => []);

vi.mock("@modelcontextprotocol/client", async (original) => {
  const client = await original<typeof import("@modelcontextprotocol/client")>();
  const registerClient: typeof client.registerClient = async (server, options) => {
    reached.push(JSON.stringify([String(server), options]));
    const { fetchFn } = options;
    if (fetchFn === undefined) throw new Error("The client would send the registration itself.");
    try {
      const result = await client.registerClient(server, {
        ...options,
        fetchFn: async (input, init) => {
          const response = await fetchFn(input, init);
          reached.push(
            JSON.stringify([response.status, [...response.headers], await response.clone().text()]),
          );
          return response;
        },
      });
      reached.push(JSON.stringify(result));
      return result;
    } catch (error) {
      reached.push(`${String(error)} ${JSON.stringify(error)}`);
      throw error;
    }
  };
  return { ...client, registerClient };
});

const AS = "https://auth.sdk.example";
const BACK = "https://mipi.example/api/plugs/oauth/callback";
const MARK = "do-not-pass";
const ANSWER = {
  client_id: "c-1",
  client_secret: `${MARK}-client-secret`,
  client_secret_expires_at: 0,
  registration_access_token: `${MARK}-registration-token`,
  registration_client_uri: `${AS}/register/${MARK}-address`,
  token_endpoint_auth_method: "client_secret_post",
  redirect_uris: [BACK],
  vendor_api_key: `${MARK}-field-of-its-own`,
};
const HEADERS = { "Set-Cookie": `s=${MARK}-cookie`, Authorization: `Bearer ${MARK}-header` };

const registering = (answer: () => Response, scope?: string) =>
  register(`${AS}/register`, BACK, [], async () => answer(), ["client_secret_post"], scope);

afterEach(() => {
  reached.length = 0;
});

describe("the official client and a registration's credentials", () => {
  it("never gets them from a registration that worked, while MiPi keeps the client secret", async () => {
    expect(
      await registering(() => Response.json(ANSWER, { status: 201, headers: HEADERS }), "read"),
    ).toEqual({
      kind: "registered",
      client: {
        clientId: "c-1",
        clientSecret: ANSWER.client_secret,
        tokenAuth: "client_secret_post",
        dcr: true,
      },
    });
    // Its arguments, the answer and what it made of it: the client was really asked, and listened to.
    expect(reached).toHaveLength(3);
    expect(reached.join("\n")).not.toContain(MARK);
    // Nothing of the service's at all, not even the client ID.
    expect(reached.join("\n")).not.toContain("c-1");
  });

  it.each([
    ["a refusal", () => Response.json(ANSWER, { status: 400, headers: HEADERS }), 6],
    ["a failure for now", () => Response.json(ANSWER, { status: 503, headers: HEADERS }), 3],
    ["an answer that isn't JSON", () => new Response(`secret=${MARK}`, { headers: HEADERS }), 3],
    ["a list", () => Response.json([ANSWER], { headers: HEADERS }), 3],
  ])("never gets them from %s", async (_name, answer, heard) => {
    const outcome = await registering(answer, "read");
    expect(outcome).toMatchObject({ kind: "refused" });
    // A refusal is tried once more without scopes, so the client is heard twice.
    expect(reached).toHaveLength(heard);
    expect(reached.join("\n")).not.toContain(MARK);
    expect(JSON.stringify(outcome)).not.toContain(MARK);
  });
});
