import assert from "node:assert/strict";
import { test } from "node:test";
import { chatSpeed, covered, gate, p95, underHash } from "./validate-verdict.mjs";

// As on Cloudflare on January 1, 2027: a round trip of 58 ms, a hash of 193 ms, an idle turn of 134 ms.
const timing = { roundTrip: 58, jitter: 20, hashMs: 193 };
const hashed = (sent, at = sent + 58 + 193) => ({ sent, at, status: 401 });
const turnAt = (from, ms = 134) => ({ from, to: from + ms });
const many = (n, value) => Array.from({ length: n }, () => value);

test("a turn sent early in a lone hash counts, one sent three round trips later doesn't", () => {
  assert.equal(underHash(turnAt(48), [hashed(0)], timing), true);
  assert.equal(underHash(turnAt(3 * 58), [hashed(0)], timing), false);
  // That one counted before, because its answer came more than a round trip after the turn began.
  assert.ok(hashed(0).at > 3 * 58 + 58);
});

test("a late answer doesn't pass for a longer hash, and a refused attempt is none", () => {
  const late = hashed(0, 58 + 193 + 20);
  assert.equal(underHash(turnAt(165), [late], timing), false);
  assert.equal(underHash(turnAt(165), [late], { ...timing, jitter: 0 }), true);
  assert.equal(covered(turnAt(48), [{ ...hashed(0), status: 429 }], timing), 0);
  assert.equal(covered(turnAt(1_000), [hashed(0)], timing), 0);
});

test("a stalled turn counts against the hash, and hashes at once aren't counted twice", () => {
  assert.equal(underHash(turnAt(48, 2_000), [hashed(0)], timing), true);
  const one = covered(turnAt(150), [hashed(0)], timing);
  assert.equal(covered(turnAt(150), [hashed(0), hashed(0)], timing), one);
});

test("two hashes one after the other count as two, also when their answers come together", () => {
  // Measured locally: the turn was over after the first, and both answers came after the second.
  const local = { roundTrip: 6, jitter: 7, hashMs: 207 };
  const both = [hashed(-53, 366), hashed(-53, 367)];
  assert.equal(underHash(turnAt(0, 186), both, local), true);
  assert.equal(underHash(turnAt(0, 186), both.slice(1), local), false);
});

test("chat speed fails on the median and on p95 alone, and says nothing without enough load", () => {
  const idle = many(60, 134);
  assert.equal(chatSpeed(idle, many(60, 140), 60).passed, true);
  assert.equal(chatSpeed(idle, many(60, 200), 60).passed, false);
  const tail = [...many(56, 134), ...many(4, 600)];
  assert.equal(p95(tail), 600);
  assert.equal(chatSpeed(idle, tail, 60).passed, false);
  assert.equal(chatSpeed(idle, many(29, 134), 60).passed, undefined);
  assert.equal(chatSpeed(idle, [], 0).passed, undefined);
});

test("the gate must hold in every volley", () => {
  const volley = (refused) => [
    ...many(refused, { status: 429 }),
    ...many(10 - refused, { status: 401 }),
  ];
  assert.equal(gate(many(20, volley(9))).passed, true);
  // 171 of 200 refused, and still one volley in which the gate let everyone through.
  const one = gate([...many(19, volley(9)), volley(0)]);
  assert.equal(one.passed, false);
  assert.match(one.detail, /held in 19 of 20/);
  assert.equal(gate([]).passed, false);
});
