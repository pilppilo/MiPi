import { describe, expect, it, vi } from "vitest";
import type { AvatarMood } from "../src/client/avatar-mood.ts";
import {
  FaceMotion,
  type FaceParts,
  FaceStage,
  type StagePage,
  stillFace,
} from "../src/client/face-motion.ts";

const MOODS: readonly AvatarMood[] = [
  "idle",
  "listening",
  "thinking",
  "working",
  "needs-you",
  "done",
  "asleep",
];

/** A page the test drives: its clock, frames, visibility, motion setting and what is in view. */
function fakePage() {
  const frames = new Map<number, (time: number) => void>();
  const watched = new Map<Element, (inView: boolean) => void>();
  const listeners = { visibility: () => {}, motion: () => {} };
  const page = { now: 1000, hidden: false, reduced: false };
  let nextId = 0;
  const env: StagePage = {
    now: () => page.now,
    requestFrame: (callback) => {
      frames.set(++nextId, callback);
      return nextId;
    },
    cancelFrame: (id) => void frames.delete(id),
    hidden: () => page.hidden,
    onVisibility: (callback) => void (listeners.visibility = callback),
    reducedMotion: () => page.reduced,
    onReducedMotion: (callback) => void (listeners.motion = callback),
    watch: (element, callback) => {
      watched.set(element, callback);
      return () => void watched.delete(element);
    },
  };
  return {
    stage: new FaceStage(env),
    frames,
    watched,
    frame(time = page.now + 16) {
      page.now = Math.max(page.now, time);
      const due = [...frames.values()];
      frames.clear();
      for (const callback of due) callback(time);
    },
    show(parts: FaceParts, inView: boolean) {
      watched.get(parts.root)!(inView);
    },
    hide(hidden: boolean) {
      page.hidden = hidden;
      listeners.visibility();
    },
    reduce(reduced: boolean) {
      page.reduced = reduced;
      listeners.motion();
    },
    skip(ms: number) {
      page.now += ms;
    },
  };
}

function fakeParts() {
  const left = vi.fn();
  const right = vi.fn();
  const body = { style: { transform: "" } };
  const parts = {
    root: {},
    body,
    eyes: [{ setAttribute: left }, { setAttribute: right }],
  } as unknown as FaceParts;
  return { parts, left, right, body };
}

describe("how a face moves (MIPI-225)", () => {
  it("draws real eyes in every mood, moving and still", () => {
    for (const mood of MOODS) {
      const motion = new FaceMotion("dip", "idle", () => 0.5);
      motion.show("dip", mood);
      for (let i = 0; i < 400; i++) {
        const { transform, eyes } = motion.step(1 / 60);
        expect(`${transform}${eyes.join("")}`, mood).not.toMatch(/NaN|undefined|Infinity/);
      }
      expect(motion.still(), mood).toEqual(stillFace("dip", mood));
      // Nothing moves in a still pose, however long it stands.
      expect(motion.still()).toEqual(stillFace("dip", mood));
    }
    expect(new Set(MOODS.map((mood) => stillFace("dip", mood).eyes[0])).size).toBe(MOODS.length);
  });

  it("keeps the eyes when the first frame's time is before the clock", () => {
    const page = fakePage();
    const face = fakeParts();
    page.stage.add(face.parts, "dome", "working");
    page.show(face.parts, true);
    page.frame(400);
    page.frame(1016);
    expect(face.left).toHaveBeenCalledTimes(2);
    for (const [, path] of face.left.mock.calls) expect(path).not.toMatch(/NaN/);
  });
});

describe("the stage every face is on", () => {
  it("runs one loop for the faces in view, and none when there are none", () => {
    const page = fakePage();
    const [a, b] = [fakeParts(), fakeParts()];
    const first = page.stage.add(a.parts, "dip", "idle");
    page.stage.add(b.parts, "flat", "idle");
    expect(page.frames.size).toBe(0);
    page.show(a.parts, true);
    expect(page.frames.size).toBe(1);
    page.frame();
    expect(page.frames.size).toBe(1);
    expect(a.left).toHaveBeenCalledTimes(1);
    expect(b.left).not.toHaveBeenCalled();
    page.show(b.parts, true);
    expect(page.frames.size).toBe(1);
    page.show(b.parts, false);
    first.remove();
    expect(page.frames.size).toBe(0);
    expect(page.watched.size).toBe(1);
  });

  it("stops in a hidden tab, and carries on from where it was", () => {
    const page = fakePage();
    const face = fakeParts();
    page.stage.add(face.parts, "dip", "idle");
    page.show(face.parts, true);
    page.frame();
    page.hide(true);
    expect(page.frames.size).toBe(0);
    page.skip(3_600_000);
    page.hide(false);
    expect(page.frames.size).toBe(1);
    const before = face.body.style.transform;
    page.frame();
    // An hour away moves it by one frame, not an hour.
    const squash = (transform: string) => Number(/, ([\d.]+)\)$/.exec(transform)![1]);
    expect(Math.abs(squash(face.body.style.transform) - squash(before))).toBeLessThan(0.05);
  });

  it("shows still poses with reduced motion, without a loop", () => {
    const page = fakePage();
    const face = fakeParts();
    page.reduce(true);
    const handle = page.stage.add(face.parts, "peak", "idle");
    page.show(face.parts, true);
    expect(page.frames.size).toBe(0);
    handle.show("peak", "needs-you");
    expect(face.left).toHaveBeenLastCalledWith("d", stillFace("peak", "needs-you").eyes[0]);
    page.reduce(false);
    expect(page.frames.size).toBe(1);
    page.reduce(true);
    expect(page.frames.size).toBe(0);
    expect(face.body.style.transform).toBe(stillFace("peak", "needs-you").transform);
  });
});
