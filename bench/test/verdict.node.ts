// The cases for missing metrics are adapted from earendil-works/pi apps/roam/bench/test/verdict.test.ts @ 6549fef, MIT © 2026 Earendil Inc. (see LICENSES/pi.txt)
/** The interval rule and the paired verdict (MIPI-263). */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decide, intervalOf } from "../interval.ts";
import { compareRounds, type MetricDefinition, outcomeOf, type Round } from "../verdict.ts";

const TIME: MetricDefinition = { name: "turn", unit: "ms", decides: true, tolerance: 5 };
const SHOWN: MetricDefinition = { name: "start", unit: "ms", decides: false, tolerance: 5 };
const rounds = (base: readonly (number | undefined)[], head: readonly (number | undefined)[]) =>
  base.map((value, i): Round => {
    const values = (one: number | undefined) =>
      new Map<string, number>(one === undefined ? [] : [["turn", one]]);
    return { base: values(value), head: values(head[i]) };
  });
const kindOf = (base: readonly (number | undefined)[], head: readonly (number | undefined)[]) =>
  compareRounds([TIME], rounds(base, head))[0]!.verdict;
const TWENTY = Array.from({ length: 10 }, () => 20);

describe("interval", () => {
  test("6 pairs use the whole range, for 96.9 %", () => {
    const interval = intervalOf([3, 1, 2, 6, 5, 4]);
    assert.deepEqual(
      [interval.low, interval.high, interval.median, interval.confidence],
      [1, 6, 3.5, 0.96875],
    );
  });
  test("10 pairs drop one from each end, for 97.9 %", () => {
    const interval = intervalOf([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    assert.deepEqual([interval.low, interval.high, interval.median], [2, 9, 5.5]);
    assert.equal(interval.confidence.toFixed(3), "0.979");
  });
  test("5 pairs never decide, however large the change", () =>
    assert.equal(decide(intervalOf([50, 50, 50, 50, 50]), 2), "withheld"));
  test("the whole interval must clear the tolerance", () => {
    assert.equal(decide(intervalOf([50, 51, 52, 50, 49, 53]), 2), "regressed");
    assert.equal(decide(intervalOf([-50, -51, -52, -50, -49, -53]), 2), "improved");
    assert.equal(decide(intervalOf([0, 1, -1, 0.5, 0, 1.9]), 2), "unchanged");
    assert.equal(decide(intervalOf([0, 1, -1, 0.5, 0, 2.1]), 2), "withheld");
  });
  test("no pairs is an error, not a zero", () =>
    assert.throws(() => intervalOf([]), /at least one/));
});

describe("verdict", () => {
  test("pairs rounds, so a load that hits both arms cancels out", () => {
    const load = [0, 100, 5, 300, 0, 40, 0, 80, 10, 0];
    const base = load.map((extra) => 20 + extra);
    assert.equal(kindOf(base, base).kind, "unchanged");
    assert.equal(
      kindOf(
        base,
        base.map((value) => value + 50),
      ).kind,
      "regressed",
    );
  });
  test("one wild round doesn't decide over ten", () =>
    assert.equal(kindOf(TWENTY, [900, ...TWENTY.slice(1)]).kind, "unchanged"));
  test("rounds that point both ways are withheld", () =>
    assert.equal(kindOf(TWENTY, [40, 1, 40, 1, 40, 1, 40, 1, 40, 1]).kind, "withheld"));
  test("a metric missing in some rounds is incomplete and names them", () =>
    assert.deepEqual(kindOf(TWENTY, [20, undefined, ...TWENTY.slice(2)]), {
      kind: "incomplete",
      base: [],
      head: [2],
    }));
  test("a failed run leaves its round incomplete", () => {
    const [first, ...rest] = rounds(TWENTY, TWENTY);
    assert.deepEqual(compareRounds([TIME], [{ base: first!.base! }, ...rest])[0]!.verdict, {
      kind: "incomplete",
      base: [],
      head: [1],
    });
  });
  test("a metric only one side has is new or gone", () => {
    const none = TWENTY.map(() => undefined);
    assert.equal(kindOf(none, TWENTY).kind, "new");
    assert.equal(kindOf(TWENTY, none).kind, "gone");
  });
});

describe("outcome", () => {
  const row = (
    metric: MetricDefinition,
    kind: "regressed" | "improved" | "unchanged" | "withheld",
  ) => ({
    metric,
    verdict: { kind },
  });
  test("a problem beats every speed verdict", () => {
    assert.equal(outcomeOf([row(TIME, "improved")], ["wrong answer"]), "invalid");
    assert.equal(outcomeOf([row(TIME, "regressed")], ["wrong answer"]), "invalid");
  });
  test("one regression beats an improvement elsewhere", () =>
    assert.equal(outcomeOf([row(TIME, "improved"), row(TIME, "regressed")], []), "regressed"));
  test("a withheld or missing deciding metric withholds", () => {
    assert.equal(outcomeOf([row(TIME, "unchanged"), row(TIME, "withheld")], []), "withheld");
    assert.equal(outcomeOf([{ metric: TIME, verdict: { kind: "gone" } }], []), "withheld");
  });
  test("a metric that is only shown never decides", () =>
    assert.equal(
      outcomeOf([row(TIME, "unchanged"), row(SHOWN, "regressed")], []),
      "no regression",
    ));
});
