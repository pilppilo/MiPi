import { it, expect } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { openProbe } from "../src/agent/pi/image-probe.ts";
it("runs disposable WS probes", async () => {
  await runInDurableObject(env.AGENT.getByName("probe-test"), async (agent, state) => {
    await state.blockConcurrencyWhile(async () => {});
    await agent.exportBegin();
    for (let i = 0; i < 2; i++) {
      await state.storage.deleteAll();
      const probe = await openProbe(state.storage, env);
      const [client, server] = Object.values(new WebSocketPair());
      client.accept();
      await probe.attach(server);
      try {
        for (const op of ["fit", "seed", "watch", "page", "search", "privacy", "follow"]) {
          const reply = new Promise<string>((resolve) => {
            client.addEventListener("message", function read(e) {
              if (typeof e.data === "string" && !JSON.parse(e.data).event) {
                client.removeEventListener("message", read);
                resolve(e.data);
              }
            });
          });
          client.send(
            JSON.stringify({
              op,
              count: 2,
              mime: "image/png",
              images: [
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              ],
            }),
          );
          const data = JSON.parse(await reply);
          console.log(op, data.error, Object.keys(data.result ?? {}));
          expect(data.error).toBeUndefined();
          if (op === "follow") expect(data.result.answer).toBe(true);
        }
      } finally {
        client.close();
        await probe.close();
      }
    }
  });
}, 30000);
