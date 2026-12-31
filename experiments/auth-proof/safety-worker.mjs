import { lifecycle } from "./lifecycle.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject } from "cloudflare:workers";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { MipiAgent } from "../../src/agent/agent-do.ts";
import { agentObjectId } from "../../src/lib/identity.ts";
import { origin } from "./auth.mjs";
import { chatCloser, SIGNED_OUT } from "./chats.mjs";
import { MODEL_TABLES, ownerAuth } from "./owner.mjs";

const agentOf = (env) => env.AGENT.getByName(agentObjectId(env));

/**
 * The owner policy on an object's own storage. `chats`: closes the agent's chats when a session ends. It takes the
 * object's alarm, so never in the agent's own object.
 */
function open(ctx, env, { setup = false, chats = false } = {}) {
  const query = (sql, ...values) => ctx.storage.sql.exec(sql, ...values).toArray();
  if (query("SELECT 1 FROM sqlite_master WHERE name = ?", MODEL_TABLES[0]).length === 0)
    ctx.storage.transactionSync(() => query(env.DDL));
  const schema = {};
  for (const table of MODEL_TABLES) {
    const columns = {};
    for (const { name, type } of query(`PRAGMA table_info(${table})`))
      columns[name] =
        type.toLowerCase() === "date"
          ? integer(name, { mode: "timestamp_ms" })
          : type.toLowerCase() === "integer"
            ? integer(name, { mode: name === "counter" ? "number" : "boolean" })
            : text(name);
    schema[table] = sqliteTable(table, columns);
  }
  // Each request's own lab headers, so requests at the same time can't change each other's.
  const lab = new AsyncLocalStorage();
  const closer = chats
    ? chatCloser({
        storage: ctx.storage,
        query,
        close: (sessions) => agentOf(env).endSessions(sessions),
      })
    : undefined;
  let waiting;
  const config = {
    database: drizzleAdapter(drizzle(ctx.storage), {
      provider: "sqlite",
      schema,
      transaction: false,
    }),
    query,
    secret: env.SECRET,
    installer: env.INSTALLER,
    limits: JSON.parse(env.LIMITS),
    fail: async (point) => {
      const headers = lab.getStore();
      if (headers.get("x-lab-meet") === point) {
        // The first request here waits for the second, so both are past every earlier check. The second may name
        // another point: then the first goes on once the second got that far.
        if (waiting === undefined) await new Promise((resolve) => (waiting = resolve));
        else {
          waiting();
          waiting = undefined;
        }
      }
      if (headers.get("x-lab-stop") !== point) return;
      // What was written so far is on disk, then the object is gone: a crash at this point.
      await ctx.storage.sync();
      ctx.abort("Stopped by the lab");
      await new Promise(() => {});
    },
  };
  /** Runs a request, then sees to the sessions it ended. The answer doesn't wait for the agent. */
  const serve = (headers, work) =>
    lab.run(headers, async () => {
      try {
        return await work();
      } finally {
        closer?.arm();
        if (closer !== undefined) ctx.waitUntil(closer.flush());
      }
    });
  if (setup) {
    const flow = lifecycle({
      ...config,
      ctx,
      arm: closer.arm,
      ticketHash: env.TICKET_HASH,
      expires: env.EXPIRES,
      clock: () => Date.now() + Number(lab.getStore()?.get("x-lab-later") ?? 0),
    });
    return {
      closer,
      session: (headers) => serve(headers, () => flow.session(headers)),
      handle: (request) => serve(request.headers, () => flow.fetch(request)),
    };
  }
  const auth = ownerAuth({ ...config, ...(chats ? { during: closer.during } : {}) });
  return {
    closer,
    isOwner: (headers) => serve(headers, () => auth.isOwner(headers)),
    session: (headers) => serve(headers, () => auth.session(headers)),
    handle: (request) => serve(request.headers, () => auth.handle(request)),
  };
}

/** Sign-in in an object of its own. */
class SignIn extends DurableObject {
  #auth;
  constructor(ctx, env, setup) {
    super(ctx, env);
    this.#auth = open(ctx, env, { setup, chats: true });
  }
  fetch(request) {
    return this.#auth.handle(request);
  }
  isOwner(headers) {
    return this.#auth.isOwner(new Headers(headers));
  }
  /** The session that may open a chat, or undefined. */
  session(headers) {
    return this.#auth.session(new Headers(headers));
  }
  live(session) {
    return this.#auth.closer.live(session);
  }
  alarm() {
    return this.#auth.closer.alarm();
  }
  /** When the alarm goes off next, or null. */
  nextAlarm() {
    return this.ctx.storage.getAlarm();
  }
}

export class Lifecycle extends SignIn {
  constructor(ctx, env) {
    super(ctx, env, true);
  }
}

export class OwnerAuth extends SignIn {
  constructor(ctx, env) {
    super(ctx, env, false);
  }
}

/** Set by the Worker alone, over whatever the client sent. */
const SESSION = "x-mipi-session";
const sessionTag = (session) => `session:${session}`;

/** The real agent, plus chats that know their session, and a value that a backup must carry. */
export class Agent extends MipiAgent {
  static #opening = new AsyncLocalStorage();
  #deaf = 0;
  constructor(ctx, env) {
    // Tags are set only when a socket is accepted, inside MipiAgent. The real sign-in passes them there itself.
    const accept = ctx.acceptWebSocket.bind(ctx);
    ctx.acceptWebSocket = (socket, tags) => {
      const session = Agent.#opening.getStore();
      accept(socket, session === undefined ? tags : [...tags, sessionTag(session)]);
    };
    super(ctx, env);
  }
  fetch(request) {
    return Agent.#opening.run(request.headers.get(SESSION) ?? undefined, () =>
      super.fetch(request),
    );
  }
  /** Closes the chats these sessions opened. Works in every state of the agent. */
  endSessions(sessions) {
    if (this.#deaf > 0) {
      this.#deaf -= 1;
      throw new Error("Deaf for the lab");
    }
    for (const session of sessions)
      for (const socket of this.ctx.getWebSockets(sessionTag(session)))
        socket.close(SIGNED_OUT, "Signed out");
  }
  /**
   * `close` only asks the client to go. One that doesn't answer keeps its side open, and what it sends still arrives
   * here, where MipiAgent would carry it out.
   */
  async webSocketMessage(socket, message) {
    if (socket.readyState !== WebSocket.READY_STATE_OPEN) return;
    await super.webSocketMessage(socket, message);
  }
  /** The next `times` calls to `endSessions` fail. */
  deafen(times) {
    this.#deaf = times;
  }
  /** Marks the stored data as a newer build's, which this one refuses to open from its next start. */
  outdate() {
    this.ctx.storage.sql.exec("UPDATE app_meta SET value = '99' WHERE key = 'conversation_kinds'");
  }
  note(value) {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS lab_note (value TEXT)");
    if (value !== undefined) {
      this.ctx.storage.sql.exec("DELETE FROM lab_note");
      this.ctx.storage.sql.exec("INSERT INTO lab_note VALUES (?)", value);
    }
    return this.ctx.storage.sql.exec("SELECT value FROM lab_note").toArray()[0]?.value ?? null;
  }
}

/** The real agent with sign-in in the same storage. */
export class SharedAgent extends Agent {
  signIn(url, init) {
    return open(this.ctx, this.env).handle(new Request(url, init));
  }
  isOwner(headers) {
    return open(this.ctx, this.env).isOwner(new Headers(headers));
  }
}

const ADMIN = new Set([
  "note",
  "deafen",
  "outdate",
  "adminStatus",
  "exportBegin",
  "exportPage",
  "exportEnd",
  "restoreBegin",
  "restoreRows",
  "restoreEnd",
]);

/**
 * Opens a chat. The session is checked before, to let nobody else reach the agent, and again once the agent has the
 * socket: a session that ended in between had nothing to close yet. From then on, ending it finds the socket.
 */
async function chat(request, env, auth) {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response(null, { status: 426 });
  if (request.headers.get("origin") !== origin) return new Response(null, { status: 403 });
  const session = await auth.session([...request.headers]);
  if (session === undefined) return new Response(null, { status: 401 });
  await new Promise((resolve) =>
    setTimeout(resolve, Number(request.headers.get("x-lab-wait") ?? 0)),
  );
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.set(SESSION, session);
  const response = await agentOf(env).fetch(new Request(`${origin}/api/sessions/web`, { headers }));
  if (response.webSocket === null || (await auth.live(session))) return response;
  response.webSocket.accept();
  response.webSocket.close(SIGNED_OUT, "Signed out");
  return new Response(null, { status: 401 });
}

/** `/<separate|lifecycle>/chat` opens a chat. `/<separate|shared>/api/auth/*` is sign-in, `/<separate|shared>/admin/<method>` the agent's own, for the owner only. */
export default {
  async fetch(request, env) {
    const [, layout, ...rest] = new URL(request.url).pathname.split("/");
    if (rest[0] === "chat" && layout !== "shared")
      return await chat(
        request,
        env,
        (layout === "lifecycle" ? env.FLOW : env.AUTH).getByName("owner"),
      );
    if (rest[0] === "alarm") return Response.json(await env.AUTH.getByName("owner").nextAlarm());
    if (layout === "lifecycle")
      return await env.FLOW.getByName("owner")
        .fetch(new Request(origin + "/" + rest.join("/"), request))
        .catch(() => new Response(null, { status: 500 }));
    const shared = layout === "shared";
    const agent = shared ? env.SHARED.getByName(agentObjectId(env)) : agentOf(env);
    const auth = shared ? agent : env.AUTH.getByName("owner");
    try {
      if (rest[0] === "api") {
        const url = `${origin}/${rest.join("/")}`;
        if (!shared) return await auth.fetch(new Request(url, request));
        const { method, headers } = request;
        const body = method === "GET" ? undefined : await request.arrayBuffer();
        return await agent.signIn(url, { method, headers: [...headers], body });
      }
      if (rest[0] !== "admin" || !ADMIN.has(rest[1])) return new Response(null, { status: 404 });
      if (!(await auth.isOwner([...request.headers]))) return new Response(null, { status: 401 });
      const result = await agent[rest[1]](...(await request.json()));
      return Response.json({ result: result ?? null });
    } catch (error) {
      return Response.json({ error: String(error?.message ?? error) }, { status: 500 });
    }
  },
};
