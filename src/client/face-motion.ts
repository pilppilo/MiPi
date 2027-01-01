/**
 * How a bot's face moves (MIPI-225). Every mood is one circle, the dot of the "i" in MiPi, cut by a flat lid from above
 * and from below, as a share of its height. The body is a picture: only its transform and the two eye paths change.
 *
 * `FaceMotion` is one face and touches no page. `FaceStage` draws every face on the screen from one frame loop, straight
 * to the page without rendering React again. The loop runs only while a face is in view, and never in a hidden tab or
 * with reduced motion, where each mood is a still pose.
 */
import { FACE_SHAPES, type FaceShape } from "../protocol.ts";
import type { AvatarMood } from "./avatar-mood.ts";
import { webPlatform } from "./platform/web.ts";

/** The eyes' height for each shape. Drawing units: the body is about 160 wide in `FACE_VIEW_BOX`. */
const EYE_Y: Readonly<Record<FaceShape, number>> = {
  dip: 76,
  dome: 80,
  peak: 82,
  slope: 80,
  crown: 79,
  tabs: 79,
  crest: 80,
  flat: 77,
};
const EYE_X = [49, 111] as const;
const EYE_RADIUS = 13;
export const FACE_VIEW_BOX = "-35 -42 230 230";

const POSE_KEYS = [
  "hop",
  "squash",
  "tilt",
  "turn",
  "nod",
  "lookX",
  "lookY",
  "lidLeft",
  "lidRight",
  "cheek",
  "eye",
] as const;
type Pose = Record<(typeof POSE_KEYS)[number], number>;

/** At rest: calm and awake, the lid a quarter down. */
const REST: Readonly<Pose> = {
  hop: 0, // negative is up
  squash: 1,
  tilt: 0, // degrees, as turn (around the upright axis) and nod
  turn: 0,
  nod: 0,
  lookX: 0,
  lookY: 0,
  lidLeft: 0.25,
  lidRight: 0.25,
  cheek: 0,
  eye: 1, // the eyes' size
};

/** Each value follows its goal on a spring of its own. */
const SPRINGS: Readonly<Record<keyof Pose, { stiffness: number; damping: number }>> = {
  hop: { stiffness: 220, damping: 0.7 },
  squash: { stiffness: 280, damping: 0.5 },
  tilt: { stiffness: 90, damping: 0.9 },
  turn: { stiffness: 110, damping: 0.9 },
  nod: { stiffness: 110, damping: 0.9 },
  lookX: { stiffness: 170, damping: 0.9 },
  lookY: { stiffness: 170, damping: 0.9 },
  lidLeft: { stiffness: 620, damping: 0.9 },
  lidRight: { stiffness: 620, damping: 0.9 },
  cheek: { stiffness: 420, damping: 0.9 },
  eye: { stiffness: 240, damping: 0.9 },
};

/** Where the eyes rest while working: along a line, as if reading it. */
const READING = [-9, -3, 3, 9] as const;

/** The pose a mood asks for, `t` seconds on, `since` seconds into the mood, glancing where it is told. */
function goalOf(
  mood: AvatarMood,
  t: number,
  since: number,
  glance: { readonly x: number; readonly y: number },
): Pose {
  const goal: Pose = { ...REST, squash: 1 + 0.005 * Math.sin(t * 1.7) };
  const lids = (share: number): void => {
    goal.lidLeft = goal.lidRight = share;
  };
  switch (mood) {
    case "idle":
      goal.lookX = glance.x;
      goal.lookY = glance.y;
      break;
    case "listening":
      lids(0.02);
      goal.tilt = 2;
      goal.eye = 1.03 + 0.03 * Math.abs(Math.sin(t * 4.7) * Math.sin(t * 1.6));
      break;
    case "thinking": {
      const sway = Math.sin(t * 0.9);
      goal.lookX = 9 * sway;
      goal.lookY = -5;
      goal.lidLeft = 0.25 - 0.15 * sway;
      goal.lidRight = 0.25 + 0.15 * sway;
      break;
    }
    case "working":
      goal.lookX = READING[Math.floor(t * 1.8) % READING.length]!;
      goal.lookY = 3;
      lids(0.42);
      break;
    case "needs-you":
      lids(0);
      goal.eye = 1.1;
      goal.lookY = -2;
      goal.hop = -4 * Math.max(0, Math.sin(t * 2.6));
      break;
    case "done":
      lids(0);
      goal.cheek = 0.52;
      goal.hop = since < 0.4 ? -6 * Math.sin((since / 0.4) * Math.PI) : 0;
      break;
    case "asleep":
      lids(0.87);
      goal.squash = 0.965 + 0.012 * Math.sin(t * 1.05);
      goal.lookY = 1;
      break;
    default: {
      const _: never = mood;
      return _;
    }
  }
  return goal;
}

const facing = (pose: Pose): Pose => ({
  ...pose,
  turn: pose.lookX * 1.3,
  nod: -pose.lookY * 0.9,
});

/** A mood with nothing moving: for reduced motion, and before the first frame. */
const stillPose = (mood: AvatarMood): Pose => ({
  ...facing(goalOf(mood, 0, 1, { x: 0, y: 0 })),
  hop: 0,
  squash: 1,
});

/** What a pose looks like: the body's transform and the two eye paths. */
export interface FaceDrawing {
  readonly transform: string;
  readonly eyes: readonly [left: string, right: string];
}

const drawingOf = (shape: FaceShape, pose: Pose): FaceDrawing => {
  const squash = Math.max(0.8, pose.squash);
  const y = EYE_Y[shape] + pose.lookY;
  const eye = (x: number, lid: number): string =>
    eyePath(x + pose.lookX, y, EYE_RADIUS * pose.eye, lid, pose.cheek);
  return {
    transform:
      `perspective(900px) translateY(${(pose.hop / 2.3).toFixed(2)}%) rotateZ(${pose.tilt.toFixed(2)}deg) ` +
      `rotateY(${pose.turn.toFixed(2)}deg) rotateX(${pose.nod.toFixed(2)}deg) ` +
      `scale(${(1 / Math.sqrt(squash)).toFixed(4)}, ${squash.toFixed(4)})`,
    eyes: [eye(EYE_X[0], pose.lidLeft), eye(EYE_X[1], pose.lidRight)],
  };
};

/** The still drawing of a mood, for the first render. */
export const stillFace = (shape: FaceShape, mood: AvatarMood): FaceDrawing =>
  drawingOf(shape, stillPose(mood));

/** The circle at (x, y), cut flat `lid` of its height from the top and `cheek` from the bottom. */
function eyePath(x: number, y: number, r: number, lid: number, cheek: number): string {
  const top = Math.max(0, Math.min(0.9, lid));
  const bottom = Math.max(0, Math.min(0.9 - top, cheek));
  const y1 = y - r + 2 * r * top;
  const y2 = y + r - 2 * r * bottom;
  const half = (at: number): number => Math.sqrt(Math.max(0, r * r - (at - y) ** 2));
  const w1 = half(y1);
  const w2 = half(y2);
  const n = (value: number): string => value.toFixed(2);
  return (
    `M${n(x - w1)} ${n(y1)}L${n(x + w1)} ${n(y1)}A${n(r)} ${n(r)} 0 0 1 ${n(x + w2)} ${n(y2)}` +
    `L${n(x - w2)} ${n(y2)}A${n(r)} ${n(r)} 0 0 1 ${n(x - w1)} ${n(y1)}Z`
  );
}

/** One face: its mood, and its values on their way to the mood's pose. */
export class FaceMotion {
  #shape: FaceShape;
  #mood: AvatarMood;
  #pose: Pose;
  readonly #speed: Pose;
  readonly #random: () => number;
  #t = 0;
  #moodAt = -1;
  #nextBlink: number;
  #nextGlance: number;
  #blinkUntil = 0;
  #glance = { x: 0, y: 0 };

  constructor(shape: FaceShape, mood: AvatarMood, random: () => number = Math.random) {
    this.#shape = shape;
    this.#mood = mood;
    this.#random = random;
    this.#pose = stillPose(mood);
    this.#speed = { ...REST };
    for (const key of POSE_KEYS) this.#speed[key] = 0;
    // A little apart, so a list of bots doesn't blink together.
    const apart = random() * 2;
    this.#nextBlink = 1.2 + apart;
    this.#nextGlance = 0.9 + apart;
  }

  /** The shape and mood to show now. A change gives a small squash, and a blink unless it falls asleep. */
  show(shape: FaceShape, mood: AvatarMood): void {
    if (shape !== this.#shape) {
      this.#shape = shape;
      this.#speed.squash -= 0.8;
    }
    if (mood === this.#mood) return;
    this.#mood = mood;
    this.#moodAt = this.#t;
    this.#speed.squash -= 0.25;
    if (mood !== "asleep") this.#blinkUntil = this.#t + 0.11;
  }

  /** Moves on by `dt` seconds. */
  step(dt: number): FaceDrawing {
    const random = this.#random;
    const t = (this.#t += dt);
    if (t > this.#nextBlink) {
      this.#blinkUntil = t + 0.1;
      this.#nextBlink = t + (random() < 0.18 ? 0.26 : 2.2 + random() * 3.8);
    }
    if (t > this.#nextGlance) {
      this.#glance =
        random() < 0.4 ? { x: 0, y: 0 } : { x: (random() * 2 - 1) * 9, y: (random() * 2 - 1) * 6 };
      this.#nextGlance = t + 1.3 + random() * 2.8;
    }
    const goal = facing(goalOf(this.#mood, t, t - this.#moodAt, this.#glance));
    if (t < this.#blinkUntil) {
      goal.lidLeft = goal.lidRight = 0.9;
      goal.cheek = 0;
    }
    const half = dt / 2; // two half steps keep the stiff springs stable
    for (const key of POSE_KEYS) {
      const { stiffness, damping } = SPRINGS[key];
      const drag = 2 * damping * Math.sqrt(stiffness);
      for (let i = 0; i < 2; i++) {
        this.#speed[key] +=
          ((goal[key] - this.#pose[key]) * stiffness - drag * this.#speed[key]) * half;
        this.#pose[key] += this.#speed[key] * half;
      }
    }
    return drawingOf(this.#shape, this.#pose);
  }

  /** Settles at once in the mood's still pose: reduced motion. */
  still(): FaceDrawing {
    this.#pose = stillPose(this.#mood);
    for (const key of POSE_KEYS) this.#speed[key] = 0;
    this.#blinkUntil = 0;
    return drawingOf(this.#shape, this.#pose);
  }
}

/** What the stage needs of the page; tests pass their own. */
export interface StagePage {
  now(): number;
  requestFrame(callback: (time: number) => void): number;
  cancelFrame(id: number): void;
  hidden(): boolean;
  onVisibility(callback: () => void): void;
  reducedMotion(): boolean;
  onReducedMotion(callback: () => void): void;
  /** Calls back as `element` comes into view and leaves it. The answer stops watching. */
  watch(element: Element, callback: (inView: boolean) => void): () => void;
}

/** The elements a face is drawn on. */
export interface FaceParts {
  readonly root: Element;
  readonly body: HTMLElement;
  readonly eyes: readonly [left: SVGPathElement, right: SVGPathElement];
}

interface Actor {
  readonly motion: FaceMotion;
  readonly parts: FaceParts;
  inView: boolean;
}

export interface FaceHandle {
  show(shape: FaceShape, mood: AvatarMood): void;
  remove(): void;
}

/** The longest step a frame moves a face: after a stall it carries on instead of jumping. */
const MAX_STEP = 0.033;

export class FaceStage {
  readonly #page: StagePage;
  readonly #actors = new Set<Actor>();
  #frame: number | undefined;
  #last = 0;

  constructor(page: StagePage) {
    this.#page = page;
    page.onVisibility(() => this.#run());
    page.onReducedMotion(() => {
      if (page.reducedMotion()) for (const actor of this.#actors) draw(actor, actor.motion.still());
      this.#run();
    });
  }

  add(parts: FaceParts, shape: FaceShape, mood: AvatarMood): FaceHandle {
    const actor: Actor = { motion: new FaceMotion(shape, mood), parts, inView: false };
    this.#actors.add(actor);
    const unwatch = this.#page.watch(parts.root, (inView) => {
      actor.inView = inView;
      this.#run();
    });
    if (this.#page.reducedMotion()) draw(actor, actor.motion.still());
    return {
      show: (nextShape, nextMood) => {
        actor.motion.show(nextShape, nextMood);
        if (this.#page.reducedMotion()) draw(actor, actor.motion.still());
      },
      remove: () => {
        unwatch();
        this.#actors.delete(actor);
        this.#run();
      },
    };
  }

  /** Starts the loop if a face needs it, and stops it if none does. */
  #run(): void {
    const needed =
      !this.#page.hidden() &&
      !this.#page.reducedMotion() &&
      [...this.#actors].some(({ inView }) => inView);
    if (needed && this.#frame === undefined) {
      this.#last = this.#page.now();
      this.#frame = this.#page.requestFrame(this.#tick);
    } else if (!needed && this.#frame !== undefined) {
      this.#page.cancelFrame(this.#frame);
      this.#frame = undefined;
    }
  }

  readonly #tick = (time: number): void => {
    // The first frame's time can be before `now()`: a negative step would look up a glance that isn't there, and the
    // eyes would never come back.
    const dt = Math.max(0, Math.min(MAX_STEP, (time - this.#last) / 1000));
    this.#last = time;
    for (const actor of this.#actors) if (actor.inView) draw(actor, actor.motion.step(dt));
    this.#frame = this.#page.requestFrame(this.#tick);
  };
}

function draw({ parts }: Actor, { transform, eyes }: FaceDrawing): void {
  parts.body.style.transform = transform;
  parts.eyes[0].setAttribute("d", eyes[0]);
  parts.eyes[1].setAttribute("d", eyes[1]);
}

function browserPage(): StagePage {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const watched = new Map<Element, (inView: boolean) => void>();
  const observer = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) watched.get(target)?.(isIntersecting);
  });
  return {
    now: () => performance.now(),
    requestFrame: (callback) => requestAnimationFrame(callback),
    cancelFrame: (id) => cancelAnimationFrame(id),
    hidden: () => webPlatform.visibility.current() === "hidden",
    onVisibility: (callback) => void webPlatform.visibility.subscribe(callback),
    reducedMotion: () => reduced.matches,
    onReducedMotion: (callback) => reduced.addEventListener("change", callback),
    watch: (element, callback) => {
      watched.set(element, callback);
      observer.observe(element);
      return () => {
        watched.delete(element);
        observer.unobserve(element);
      };
    },
  };
}

let stage: FaceStage | undefined;

/** The page's one stage, made when the first face is drawn. */
export const faceStage = (): FaceStage => (stage ??= new FaceStage(browserPage()));

/** The row of `avatars.webp` a shape is drawn in. */
export const sheetRow = (shape: FaceShape): number => FACE_SHAPES.indexOf(shape);
