// What `validate.mjs` decides from its samples (MDIST-39), apart from the run so that it can be tested.
import { median } from "../../bench/interval.ts";

/**
 * How much slower chat may be while passwords are checked than when idle, in ms. On January 1, 2027 the layouts without
 * a stall were at most 3 ms slower, at the median and at p95; those with one at least 301 and 416 ms.
 */
export const SLOWER = { median: 40, p95: 80 };
/** The part of a turn, or of a hash if that is shorter, that the two must have in common. */
const COVERED = 0.5;
/** The part of each volley that must be refused. */
const REFUSED = 0.5;

export const p95 = (values) =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

/**
 * How much of a chat turn went on while a password was hashed, 0 to 1. The client can only work it out: an answer left
 * half a round trip before it came, and the hash ended by then and began at most `hashMs` earlier. `jitter` is how much
 * later than usual an answer can come: that much is not counted, so a slow answer doesn't pass for a longer hash.
 * One object hashes one at a time, and may send several answers only after the last, so hashes are laid end to end.
 */
export function covered(turn, answers, { roundTrip, jitter, hashMs }) {
  const half = roundTrip / 2;
  const from = turn.from + half;
  const to = Math.max(turn.to - half, from + 1);
  const hashed = answers.filter(({ status }) => status === 401).toSorted((a, b) => b.at - a.at);
  let common = 0;
  let next = Infinity;
  for (const { sent, at } of hashed) {
    const left = Math.min(at - half, next);
    const start = Math.max(sent + half, left - hashMs);
    if (start >= left) continue;
    common += Math.max(0, Math.min(left, at - half - jitter, to) - Math.max(start, from));
    next = start;
  }
  return Math.min(1, common / Math.min(to - from, hashMs));
}
export const underHash = (turn, answers, timing) => covered(turn, answers, timing) >= COVERED;

/** Chat under load against the same chat idle. `turns` is how many were made, `loaded` those a hash ran during. */
export function chatSpeed(idle, loaded, turns) {
  if (idle.length === 0 || loaded.length === 0 || loaded.length * 2 < turns)
    return {
      passed: undefined,
      detail: `a hash ran during only ${loaded.length} of ${turns} turns`,
    };
  const by = { median: median(loaded) - median(idle), p95: p95(loaded) - p95(idle) };
  const said = (name) =>
    `${name} ${Math.round(by[name])} ms slower than idle (at most ${SLOWER[name]})`;
  return {
    passed: by.median <= SLOWER.median && by.p95 <= SLOWER.p95,
    detail: `${said("median")}, ${said("p95")}, ${loaded.length} of ${turns} turns under load`,
  };
}

/** Whether the one-at-a-time gate held in every volley. Many refusals in one can't make up for another. */
export function gate(volleys) {
  const refused = volleys.map((answers) => answers.filter(({ status }) => status === 429).length);
  const held = volleys.filter((answers, n) => refused[n] >= answers.length * REFUSED).length;
  return {
    passed: volleys.length > 0 && held === volleys.length,
    detail: `held in ${held} of ${volleys.length} volleys; refused per volley: ${refused.join(", ")}`,
  };
}
