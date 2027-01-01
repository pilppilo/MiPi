// The Worker `validate.mjs` deploys for a short while (MDIST-34, MDIST-37, MDIST-39): the latency comparison's, MiPi's
// real agent included, plus the sign-in of `lifecycle.mjs` under `/flow`. It answers only who knows its random key, and
// its model is a script in here, so it calls no provider. `/lab/*` is what the validation switches and looks up.
import { agentObjectId } from "../../src/lib/identity.ts";
import latency, {
  Agent as LatencyAgent,
  Hasher,
  Lifecycle,
  OwnerAuth,
  SharedAgent,
} from "./latency-worker.mjs";
import { model } from "./scripted-model.mjs";

/** One deployment compares both ways of checking a session, so the choice is stored and not a setting. */
export class Agent extends LatencyAgent {
  checksEachMessage() {
    return this.ctx.storage.kv.get("lab-check") === "message";
  }
  setCheck(mode) {
    this.ctx.storage.kv.put("lab-check", mode);
  }
}

export { Hasher, Lifecycle, OwnerAuth, SharedAgent };

const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  return new URL(request.url).hostname === "opencode.ai" ? model(request) : real(input, init);
};

export default {
  async fetch(request, env, ctx) {
    if (request.headers.get("x-lab") !== env.LAB) return new Response(null, { status: 404 });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/lab/")) {
      const agent = env.AGENT.getByName(agentObjectId(env));
      if (url.pathname === "/lab/dropped") return Response.json(await agent.dropped());
      if (url.pathname === "/lab/check") await agent.setCheck(url.searchParams.get("mode"));
      else if (url.pathname === "/lab/deafen")
        await agent.deafen(Number(url.searchParams.get("times")));
      else return new Response(null, { status: 404 });
      return new Response(null, { status: 204 });
    }
    if (!url.pathname.startsWith("/flow/")) return latency.fetch(request, env, ctx);
    const inner = env.ADDRESS + url.pathname.slice("/flow".length) + url.search;
    return env.FLOW.getByName("owner").fetch(new Request(inner, request));
  },
};
