import {
  type Tx,
  type Cursor,
  Harness,
  createRegistry,
  UserEntry,
  InboxDoc,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createCloudflarePiImages } from "@earendil-works/pi-durable/images/pi-images/cloudflare";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT as ctx } from "./context.ts";
import { createGoModels } from "./models.ts";
import { searchConversations, messageText } from "../history-search.ts";
import { contextTouched } from "../untrusted.ts";
import { OWNER_ALL_SCOPE } from "../visibility.ts";
const MiB = 1048576;
const project = (value: unknown) =>
  JSON.stringify(value, (key, v) =>
    key === "data" && typeof v === "string" && v.length > 1024 ? undefined : v,
  );
export async function openProbe(storage: DurableObjectStorage, env: Env) {
  const processor = createCloudflarePiImages();
  const fake = fauxProvider();
  let payloadBytes = 0,
    format = "",
    seen = 0;
  const models = createGoModels(
    (key) => (key === "OPENCODE_API_KEY" ? env.OPENCODE_API_KEY : undefined),
    undefined,
    (payload, model) => {
      format = model.api;
      payloadBytes = JSON.stringify(payload).length;
    },
  );
  models.setProvider(fake.provider);
  const harness = await Harness.open(
    await openDurableObjectSqliteStorage(storage),
    { models, registry: createRegistry() },
    ctx,
  );
  function bounded(tx: Tx): Tx {
    const scan: Tx["scanEntries"] = (query, limit, cursor) =>
      tx.scanEntries(query, Math.min(limit, 2), cursor);
    return new Proxy(tx, {
      get(target, key) {
        if (key === "scanEntries") return scan;
        const v = Reflect.get(target, key);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }
  const reader: Pick<Harness, "commit"> = {
    commit: (change, context, options) =>
      harness.commit((tx) => change(bounded(tx)), context, options),
  };
  const root = await harness.root(ctx);
  const conversationId = root.id;
  const views = new Map<WebSocket, Awaited<ReturnType<typeof root.watch>>>();
  const inbox = async () =>
    JSON.stringify((await harness.snapshot(InboxDoc, conversationId, ctx)) ?? null).length;
  const boot = crypto.randomUUID();
  let busy = false,
    active = 0;
  async function run(socket: WebSocket, raw: string) {
    if (raw.length > 2867200) return { refusedFrame: raw.length };
    const {
      op,
      images = [],
      mime,
      count,
    } = JSON.parse(raw) as { op: string; images?: string[]; mime: string; count: number };
    const before = await inbox();
    const latest = async () => (await root.entries({}, 1, undefined, ctx)).items[0];
    if (op === "fit" || op === "deepseek-v4.1-flash" || op === "qwen3.8-flash") {
      if (!Array.isArray(images) || images.length < 1 || images.length > 4) throw Error("count");
      if (
        images.reduce(
          (n, d) => n + (3 * d.length) / 4 - (d.endsWith("==") ? 2 : d.endsWith("=") ? 1 : 0),
          0,
        ) >
        2 * MiB
      )
        return { refusedDecoded: true };
      const prior = (await latest())?.id;
      const fitted: { type: "image"; data: string; mimeType: string }[] = [];
      let input = 0;
      for (const data of images) {
        if (typeof data !== "string" || data.length > 2796204) throw Error("data");
        const bytes = (
          Uint8Array as typeof Uint8Array & { fromBase64(s: string): Uint8Array }
        ).fromBase64(data);
        if (bytes.length > 2 * MiB) throw Error("bytes");
        input += bytes.length;
        const result = await fitImage(
          bytes,
          mime,
          { maxWidth: 1568, maxHeight: 1568, maxBytes: MiB },
          processor,
        );
        if (result.kind === "omitted") return { omitted: true };
        fitted.push(result.image);
      }
      const total = fitted.reduce((s, i) => s + i.data.length, 0);
      if (op === "fit") {
        const rejected = active + total > 3 * MiB;
        if (!rejected) active += total;
        if (!rejected)
          await harness.commit(
            (tx) =>
              tx.appendEntry(UserEntry, conversationId, {
                model: [{ role: "user", timestamp: Date.now(), content: fitted }],
              }),
            ctx,
          );
        return {
          input,
          total,
          active,
          rejected,
          unchanged: (await latest())?.id === prior && before === (await inbox()),
          before,
          frame: raw.length,
        };
      }
      if (String(env.MIPI_PAUSED) === "1" || prior !== undefined || images.length !== 1)
        throw Error("live guard");
      await root.configure({ model: { provider: "opencode-go", modelId: op } }, ctx);
      const sub = await root.submit(
        {
          type: "input",
          content: [
            {
              type: "text",
              text: "Name the two solid colors in this picture from left to right. Reply with just two color names.",
            },
            ...fitted,
          ],
        },
        ctx,
      );
      await sub.wait(ctx);
      const answer = (await latest())?.model?.[0];
      return {
        format,
        payloadBytes,
        recognized: answer?.role === "assistant" && /red.*blue/is.test(messageText(answer)),
        stop: answer?.role === "assistant" ? answer.stopReason : "no answer",
      };
    }
    if (op === "append") {
      await harness.commit(
        (tx) =>
          tx.appendEntry(UserEntry, conversationId, {
            model: [{ role: "user", timestamp: Date.now(), content: "ops check" }],
          }),
        ctx,
      );
      return { ok: true };
    }
    if (
      (op === "seed" || op === "full") &&
      (count === 10 || count === 20 || count === 4 || count === 2 || count === 1)
    ) {
      await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, ctx);
      active = (op === "full" ? 3 : 2) * MiB;
      for (let i = 0; i < count; i++) {
        await harness.commit(
          (tx) =>
            tx.appendEntry(UserEntry, conversationId, {
              ...(i === count - 1 ? { head: "self" as const } : {}),
              model: [
                {
                  role: "user",
                  timestamp: Date.now(),
                  content: [
                    { type: "text", text: "needle " + i },
                    ...Array.from({ length: i === count - 1 ? active / MiB : 3 }, () => ({
                      type: "image" as const,
                      mimeType: "image/jpeg",
                      data: "A".repeat(MiB),
                    })),
                  ],
                },
              ],
            }),
          ctx,
        );
      }
      return { count, entry: JSON.stringify(await latest()).length };
    }
    if (op === "watch") {
      await views.get(socket)?.stop();
      const view = await root.watch(ctx, { min: 2, max: 3 });
      views.set(socket, view);
      const rawBytes = JSON.stringify(view.value).length;
      view.start(async (call) => {
        if (call.kind === "value" && socket.readyState === 1)
          socket.send(project({ event: "ops", ops: call.ops }));
      });
      return { rawBytes, view: view.value, tabs: views.size };
    }
    if (op === "page") {
      const items = [];
      let cursor: Cursor | undefined;
      for (let i = 0; i < 25; i++) {
        const page = await harness.commit(
          (tx) => tx.scanEntries({ conversationId }, 2, cursor),
          ctx,
        );
        items.push(...page.items.map((item) => JSON.parse(project(item))));
        if (!page.next) break;
        cursor = page.next;
      }
      const jump = await root.entries({ maxEntryId: items.at(-1).id }, 2, undefined, ctx);
      return { items, jump: jump.items.map((i) => i.id) };
    }
    if (op === "search")
      return searchConversations(reader, "needle", ctx, { scope: OWNER_ALL_SCOPE, maxMatches: 25 });
    if (op === "privacy")
      return {
        touched: await harness.commit(
          (tx) => contextTouched(bounded(tx), conversationId, new Set(["probe"])),
          ctx,
        ),
      };
    if (op === "follow") {
      fake.setResponses([
        ({ messages }) => {
          seen = JSON.stringify(messages).length;
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      const sub = await root.submit({ type: "input", content: "follow up" }, ctx);
      await sub.wait(ctx);
      return { seen, answer: messageText((await latest())?.model?.[0]) === "ok" };
    }
    throw Error("unknown");
  }
  return {
    async attach(socket: WebSocket) {
      socket.accept();
      socket.addEventListener("close", () => {
        void views.get(socket)?.stop();
        views.delete(socket);
      });
      socket.addEventListener("message", async (event) => {
        if (busy || typeof event.data !== "string") {
          socket.send(JSON.stringify({ busy: true }));
          return;
        }
        busy = true;
        try {
          socket.send(project({ boot, result: await run(socket, event.data) }));
        } catch (error) {
          socket.send(
            JSON.stringify({ boot, error: error instanceof Error ? error.name : "failed" }),
          );
        } finally {
          busy = false;
        }
      });
    },
    async close() {
      for (const view of views.values()) await view.stop();
      await harness.close(ctx);
    },
  };
}
