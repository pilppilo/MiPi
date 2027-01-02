// The Worker of the latency comparison (MDIST-39): MiPi's real agent, with sign-in in the agent's own object (the
// control), in an object of its own, or in a Worker of its own. Which one is settled by the bindings (`latency.mjs`).
import { agentObjectId } from "../../src/lib/identity.ts";
import { origin } from "./auth.mjs";
import { SIGNED_OUT } from "./chats.mjs";
import { PREFIX } from "./owner.mjs";
import { Agent as ChatAgent, Hasher, Lifecycle, open, OwnerAuth } from "./safety-worker.mjs";

export { Hasher, Lifecycle, OwnerAuth };

const TAG = "session:";
const owner = (env) => env.AUTH.getByName("owner");

/** With `CHECK=message`, every message of a chat asks again whether its session still counts. */
export class Agent extends ChatAgent {
  live(session) {
    return owner(this.env).live(session);
  }
  checksEachMessage() {
    return this.env.CHECK === "message";
  }
  async webSocketMessage(socket, message) {
    if (this.checksEachMessage()) {
      const tag = this.ctx.getTags(socket).find((name) => name.startsWith(TAG));
      if (tag === undefined || !(await this.live(tag.slice(TAG.length))))
        return socket.close(SIGNED_OUT, "Signed out");
    }
    await super.webSocketMessage(socket, message);
  }
}

/**
 * The control. Sign-in shares the agent's storage and thread, so it can't have the alarm that closes chats: signing out
 * here leaves them open.
 */
export class SharedAgent extends Agent {
  #auth;
  get auth() {
    return (this.#auth ??= open(this.ctx, this.env));
  }
  signIn(url, init) {
    return this.auth.handle(new Request(url, init));
  }
  session(headers) {
    return this.auth.session(new Headers(headers));
  }
  live(session) {
    return (
      this.ctx.storage.sql
        .exec(`SELECT 1 FROM ${PREFIX}session WHERE id = ? AND expiresAt > ?`, session, Date.now())
        .toArray().length > 0
    );
  }
}

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url);
    const shared = env.LAYOUT === "shared";
    const agent = env.AGENT.getByName(agentObjectId(env));
    const auth = shared ? agent : owner(env);
    if (pathname === "/chat") {
      if (request.headers.get("origin") !== origin) return new Response(null, { status: 403 });
      const session = await auth.session([...request.headers]);
      if (session === undefined) return new Response(null, { status: 401 });
      const headers = new Headers(request.headers);
      headers.delete("cookie");
      headers.set("x-mipi-session", session);
      const response = await agent.fetch(new Request(`${origin}/api/sessions/web`, { headers }));
      if (response.webSocket === null || (await auth.live(session))) return response;
      response.webSocket.accept();
      response.webSocket.close(SIGNED_OUT, "Signed out");
      return new Response(null, { status: 401 });
    }
    if (!pathname.startsWith("/api/auth/")) return new Response(null, { status: 404 });
    // The query goes along: Cloudflare's log names a step by it (`validate.mjs`).
    const url = origin + pathname + search;
    if (!shared) return auth.fetch(new Request(url, request));
    const { method, headers } = request;
    const body = method === "GET" ? undefined : await request.arrayBuffer();
    return agent.signIn(url, { method, headers: [...headers], body });
  },
};
