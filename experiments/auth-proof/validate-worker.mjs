// The Worker `validate.mjs` deploys for a short while (MDIST-34, MDIST-37, MDIST-39): the latency comparison's, MiPi's
// real agent included, plus the sign-in of `lifecycle.mjs` under `/flow`. It answers only who knows its random key, and
// its model is a script in here, so it calls no provider.
import latency, { Agent, Lifecycle, OwnerAuth, SharedAgent } from "./latency-worker.mjs";
import { model } from "./scripted-model.mjs";

export { Agent, Lifecycle, OwnerAuth, SharedAgent };

const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  return new URL(request.url).hostname === "opencode.ai" ? model(request) : real(input, init);
};

export default {
  async fetch(request, env, ctx) {
    if (request.headers.get("x-lab") !== env.LAB) return new Response(null, { status: 404 });
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/flow/")) return latency.fetch(request, env, ctx);
    const inner = env.ADDRESS + url.pathname.slice("/flow".length) + url.search;
    return env.FLOW.getByName("owner").fetch(new Request(inner, request));
  },
};
