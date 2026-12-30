import { betterAuth } from "better-auth/minimal";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { install, origin } from "./auth.mjs";

export default {
  fetch(request, env) {
    return env.AUTH.getByName("profile").fetch(request);
  },
};
export class Profile {
  constructor(ctx, env, password) {
    this.ctx = ctx;
    const sql = ctx.storage.sql;
    if (!sql.exec("SELECT name FROM sqlite_master WHERE name='claim'").toArray().length) {
      ctx.storage.transactionSync(() => {
        sql.exec(env.DDL);
        sql.exec("CREATE TABLE claim(id INTEGER PRIMARY KEY)");
      });
    }
    // Use the upstream migration's fields with Drizzle's date and boolean codecs.
    const schema = {};
    for (const name of ["user", "session", "account", "verification", "passkey"]) {
      const columns = {};
      for (const c of sql.exec("PRAGMA table_info(" + name + ")")) {
        const type = c.type.toLowerCase();
        columns[c.name] =
          type === "date"
            ? integer(c.name, { mode: "timestamp_ms" })
            : type === "integer"
              ? integer(c.name, { mode: c.name === "counter" ? "number" : "boolean" })
              : text(c.name);
      }
      schema[name] = sqliteTable(name, columns);
    }
    this.profile = install({
      betterAuth,
      password,
      database: drizzleAdapter(drizzle(ctx.storage), {
        provider: "sqlite",
        schema,
        transaction: false,
      }),
      secret: env.SECRET,
      installer: env.INSTALLER,
      reserve: () => sql.exec("INSERT OR IGNORE INTO claim VALUES(1)").rowsWritten === 1,
      deliver: () => {
        throw Error("No recovery delivery configured on worker");
      },
      closeSockets: (id) => {
        for (const ws of ctx.getWebSockets(id)) ws.close(4401, "revoked");
      },
    });
  }
  async fetch(request) {
    if (request.headers.get("Upgrade") === "websocket") {
      if (request.headers.get("origin") !== origin) return new Response(null, { status: 403 });
      const current = await this.profile.auth.api.getSession({ headers: request.headers });
      if (!current) return new Response(null, { status: 401 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [current.session.id]);
      return new Response(null, { status: 101, webSocket: client });
    }
    return this.profile.handle(request);
  }
  webSocketClose(ws, code, reason) {
    ws.close(code, reason);
  }
}
