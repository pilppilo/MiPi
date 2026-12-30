import { lifecycle } from "./lifecycle.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject } from "cloudflare:workers";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { MipiAgent } from "../../src/agent/agent-do.ts";
import { origin } from "./auth.mjs";
import { MODEL_TABLES, ownerAuth } from "./owner.mjs";

/** The owner policy on an object's own storage. */
function open(ctx, env, setup = false) {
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
  if (setup) {
    const flow = lifecycle({
      ...config,
      ctx,
      ticketHash: env.TICKET_HASH,
      expires: env.EXPIRES,
      clock: () => Date.now() + Number(lab.getStore()?.get("x-lab-later") ?? 0),
    });
    return {
      handle(request) {
        return lab.run(request.headers, () => flow.fetch(request));
      },
    };
  }
  const auth = ownerAuth(config);
  return {
    isOwner: auth.isOwner,
    handle(request) {
      return lab.run(request.headers, () => auth.handle(request));
    },
  };
}

/** Sign-in in an object of its own. */
export class Lifecycle extends DurableObject {
  #flow = open(this.ctx, this.env, true);
  fetch(request) {
    return this.#flow.handle(request);
  }
}

export class OwnerAuth extends DurableObject {
  #auth = open(this.ctx, this.env);
  fetch(request) {
    return this.#auth.handle(request);
  }
  isOwner(headers) {
    return this.#auth.isOwner(new Headers(headers));
  }
}

/** The real agent, plus a value that a backup must carry. */
export class Agent extends MipiAgent {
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
  "adminStatus",
  "exportBegin",
  "exportPage",
  "exportEnd",
  "restoreBegin",
  "restoreRows",
  "restoreEnd",
]);

/** `/<separate|shared>/api/auth/*` is sign-in, `/<separate|shared>/admin/<method>` the agent's own, for the owner only. */
export default {
  async fetch(request, env) {
    const [, layout, ...rest] = new URL(request.url).pathname.split("/");
    if (layout === "lifecycle")
      return await env.FLOW.getByName("owner")
        .fetch(new Request(origin + "/" + rest.join("/"), request))
        .catch(() => new Response(null, { status: 500 }));
    const shared = layout === "shared";
    const agent = (shared ? env.SHARED : env.AGENT).getByName("owner");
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
