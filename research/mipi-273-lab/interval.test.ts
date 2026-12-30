import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, intervalOf } from "./interval.ts";
test("6 pairs: the range covers 96.9 %", () => {
  const i = intervalOf([3, 1, 2, 6, 5, 4]);
  assert.deepEqual([i.low, i.high, i.median, i.confidence], [1, 6, 3.5, 0.96875]);
});
test("9 pairs drop one from each end (96.1 %)", () => {
  const i = intervalOf([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual([i.low, i.high], [2, 8]);
  assert.equal(i.confidence.toFixed(3), "0.961");
});
test("5 pairs never decide", () => assert.equal(decide(intervalOf([50, 50, 50, 50, 50]), 2), "withheld"));
test("the whole interval must clear the tolerance", () => {
  assert.equal(decide(intervalOf([50, 51, 52, 50, 49, 53]), 2), "regressed");
  assert.equal(decide(intervalOf([-50, -51, -52, -50, -49, -53]), 2), "improved");
  assert.equal(decide(intervalOf([0, 1, -1, 0.5, 0, 1.9]), 2), "unchanged");
  assert.equal(decide(intervalOf([0, 1, -1, 0.5, 0, 2.1]), 2), "withheld");
});
