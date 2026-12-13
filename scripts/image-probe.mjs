import { createRequire } from "node:module";
import { once } from "node:events";
import { randomFillSync } from "node:crypto";
const wrangler = createRequire(import.meta.resolve("wrangler/package.json"));
const mf = createRequire(wrangler.resolve("miniflare"));
const sharp = mf("sharp");
const WS = mf("ws");
const log = (...args) => console.error("MIPI155", ...args);
const env = process.env;
const N = 2560,
  limit = 2097152;
async function fixture(format) {
  const pixels = Buffer.alloc(N * N * 3);
  randomFillSync(pixels);
  const image = () => sharp(pixels, { raw: { width: N, height: N, channels: 3 } });
  let best;
  if (format === "jpeg") {
    for (let quality = 38; quality > 5; quality -= 2) {
      const b = await image().jpeg({ quality, progressive: true }).toBuffer();
      if (b.length <= limit) {
        best = b;
        break;
      }
    }
  } else {
    for (let rows = 265; rows > 205; rows -= 5) {
      pixels.fill(0, N * rows * 3);
      const b = await (
        format === "webp" ? image().webp({ lossless: true, effort: 1 }) : image().png()
      ).toBuffer();
      if (b.length <= limit) {
        best = b;
        break;
      }
    }
  }
  if (!best || best.length < 1900000) throw Error("fixture size " + format + " " + best?.length);
  log(format, best.length);
  return best.toString("base64");
}
const fixtures = {};
for (const type of ["jpeg", "webp", "png"]) fixtures[type] = await fixture(type);
if (process.argv.includes("--fixtures")) process.exit(0);
const base = new URL(env.WORKER_URL);
if (
  !/^https:\/\/mipi-staging\.[\w-]+\.workers\.dev$/.test(base.origin) ||
  env.TARGET !== "staging" ||
  env.GITHUB_REF_NAME !== "mipi-155-staging-probes"
)
  throw Error("staging only");
const path = new URL("/api/admin/image-probe", base);
const headers = env.CF_ACCESS_CLIENT_ID
  ? {
      "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID,
      "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET,
    }
  : { Authorization: "Bearer " + env.ADMIN_TOKEN };
async function clear() {
  const res = await fetch(path, {
    method: "DELETE",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok || !(await res.json()).clean) throw Error("cleanup " + res.status);
}
let sockets = [],
  boot,
  ops = 0;
async function tab() {
  const ws = new WS(path.href.replace("https:", "wss:"), {
    headers,
    handshakeTimeout: 12000,
    perMessageDeflate: false,
  });
  sockets.push(ws);
  ws.on("error", () => {});
  await once(ws, "open");
  ws.on("message", (b) => {
    if (JSON.parse(b).event) ops += b.length;
  });
  return ws;
}
async function send(ws, op, params = {}) {
  const start = Date.now();
  const res = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("timeout " + op)), 45000);
    function read(b) {
      const data = JSON.parse(b);
      if (data.event) return;
      clearTimeout(timeout);
      ws.off("close", closed);
      ws.off("message", read);
      if (boot && data.boot !== boot) log("boot changed", op);
      boot = data.boot;
      if (data.error || data.busy) return reject(Error(op + " " + (data.error ?? "busy")));
      const { items, view: _view, matches, ...rest } = data.result;
      log(
        op,
        JSON.stringify({
          ...rest,
          items: items?.length,
          matches: matches?.length,
          bytes: b.length,
          ms: Date.now() - start,
          ops,
        }),
      );
      resolve(data.result);
    }
    function closed(code) {
      clearTimeout(timeout);
      reject(Error("closed " + op + " " + code));
    }
    ws.once("close", closed);
    ws.on("message", read);
    ws.send(JSON.stringify({ op, ...params }));
  });
  return res;
}
async function scenario(name, run) {
  log("start", name);
  ops = 0;
  boot = undefined;
  try {
    await run(await tab());
  } catch (e) {
    log("failure", name, e.message.slice(0, 100));
  } finally {
    for (const s of sockets) s.terminate();
    sockets = [];
    await clear();
  }
}
await clear();
const picture = await sharp(
  Buffer.from(
    '<svg width="384" height="192"><rect width="192" height="192" fill="red"/><rect x="192" width="192" height="192" fill="blue"/></svg>',
  ),
)
  .png()
  .toBuffer();
for (const model of ["deepseek-v4.1-flash", "qwen3.8-flash"])
  await scenario(model, (ws) =>
    send(ws, model, { mime: "image/png", images: [picture.toString("base64")] }),
  );
for (const mime of ["jpeg", "webp", "png"])
  for (const n of mime === "png" ? [1] : [1, 4]) {
    await scenario(mime + n, (ws) =>
      send(ws, "fit", { images: Array(n).fill(fixtures[mime]), mime: "image/" + mime }),
    );
  }
for (const count of [1, 2, 10, 20])
  await scenario("entries " + count, async (ws) => {
    await send(ws, "seed", { count });
    await send(ws, "watch");
    const b = await tab();
    await send(b, "watch");
    ws.close();
    await once(ws, "close");
    const c = await tab();
    await send(c, "watch");
    await send(c, "page");
    if (count <= 2) await send(c, "fit", { images: [fixtures.jpeg], mime: "image/jpeg" });
    for (const op of ["search", "privacy", "follow"]) await send(c, op);
  });
log("cleaned");
