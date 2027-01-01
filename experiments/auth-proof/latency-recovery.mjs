// What a reset costs (MDIST-39): the owner's recovery in `lifecycle.mjs`, which needs an alarm and so a sign-in object of
// its own. The control can't run it. `SIGN_IN_WORKER=1` measures it with sign-in in a Worker of its own.
//   node latency-recovery.mjs
import assert from "node:assert/strict";
import { median } from "../../bench/interval.ts";
import { device } from "./device.mjs";
import { installation, passkeyFlow, signInApart } from "./lab.mjs";

const ROUNDS = 20;
const times = { "ask for a reset": [], "check its status": [], "confirm the new passkey": [] };
const timed = async (step, work) => {
  const from = performance.now();
  const result = await work();
  times[step].push(performance.now() - from);
  return result;
};

const lab = await installation();
const flow = passkeyFlow(lab);
for (let n = 0; n < ROUNDS; n++) {
  const asked = await timed("ask for a reset", () => flow.reset());
  await flow.save(asked.value);
  assert.equal((await timed("check its status", () => flow.status(asked.proof))).state, "ready");
  const confirm = await flow.enrollment(device("owner.test"), asked.proof);
  assert.equal((await timed("confirm the new passkey", () => confirm())).status, 204);
}
console.log(signInApart ? "own Worker" : "own object");
console.table(
  Object.fromEntries(
    Object.entries(times).map(([step, values]) => [
      step,
      {
        n: values.length,
        "median ms": Math.round(median(values) * 10) / 10,
        "most ms": Math.round(Math.max(...values) * 10) / 10,
      },
    ]),
  ),
);
await lab.stop();
