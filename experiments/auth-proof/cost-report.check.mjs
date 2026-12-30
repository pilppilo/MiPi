import assert from "node:assert/strict";
import { test } from "node:test";
import { eventsFrom, report, verdict } from "./cost-report.mjs";

const event = (step, place, outcome = "ok", cpuTime = 5) => ({
  outcome,
  cpuTime,
  wallTime: 9,
  executionModel: place === "object" ? "durableObject" : "stateless",
  entrypoint: place === "object" ? "CostProfile" : undefined,
  logs: [{ message: ['a } brace and a \\" quote {'] }],
  event: { request: { url: `https://owner.test/x?step=${step}`, headers: { cookie: "private" } } },
});
const log = (...events) => events.map((e) => JSON.stringify(e, null, 2)).join("\n");
const many = (n, ...args) => Array.from({ length: n }, () => event(...args));
const run = (...groups) => verdict(eventsFrom(log(...groups.flat())));
const cutOff = many(3, "worker scrypt", "worker", "exceededCpu");

test("reads the log, keeps nothing private and skips a half-written last event", () => {
  const raw = log(event("sign-in", "object"), event("sign-in", "worker")) + '\n{ "outcome": "ok", ';
  const events = eventsFrom(raw);
  assert.deepEqual(
    events.map(({ place }) => place),
    ["object", "worker"],
  );
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("says yes only when the plain Worker was cut off and the object wasn't", () => {
  const fine = many(3, "sign-in", "object");
  assert.match(run(cutOff, fine, many(2, "burst sign-in", "object")), /^YES/);
  assert.match(run(many(3, "worker scrypt", "worker"), fine), /^UNCLEAR.*free plan/);
  assert.match(run(cutOff, fine, many(1, "sign-in", "object", "exceededCpu")), /^NO: 1 of 4/);
  assert.match(run(cutOff, fine, many(1, "sign-in", "object", "exception")), /^UNCLEAR: 1 of 4/);
  assert.match(run(cutOff, fine, many(1, "burst sign-in", "object", "exceededMemory")), /^ONE AT/);
  assert.match(run(cutOff), /^UNCLEAR: too few/);
});

test("shows the object's own CPU, not the thin Worker's in front", () => {
  const events = eventsFrom(
    log(event("sign-in", "worker", "ok", 1), event("sign-in", "object", "ok", 62)),
  );
  assert.match(
    report([{ step: "sign-in", status: 200, wall: 80 }], events),
    /sign-in +200×1 +80 +62 +62 +ok×1/,
  );
});

test("gives no CPU for work in the object when only the Worker in front was logged", () => {
  const events = eventsFrom(
    log(event("session check", "worker", "ok", 0), event("worker none", "worker", "ok", 0)),
  );
  const samples = ["session check", "worker none"].map((step) => ({ step, status: 200, wall: 35 }));
  assert.match(report(samples, events), /session check +200×1 +35 +\? +\? +-\n/);
  assert.match(report(samples, events), /worker none +200×1 +35 +0 +0 +ok×1/);
});
