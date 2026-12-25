/**
 * MIPI-223: how a MiPi avatar moves. A reference to port, not shipped code: it runs the mockup's screens and has no
 * dependencies. In the app this becomes one module under `src/client/`, driven by a single frame loop.
 *
 * Every look is the same circle (the dot of the "i" in MiPi), cut by a flat lid from above (`lidL`, `lidR`) and from
 * below (`cheek`), as a share of its height. The body is a picture; only its transform and the two eye paths change.
 * Drawing units: the body is about 160 wide in the view box "-35 -42 230 230".
 */

/** The eyes' height for each shape, in the order of the rows in `assets/avatars.webp`. */
const EYE_Y = [76, 80, 82, 80, 79, 79, 80, 77];
const EYE_X = [49, 111];
const EYE_RADIUS = 13;

/** At rest: calm and awake, the lid a quarter down. */
const REST = {
  y: 0, // hop, negative is up
  squash: 1,
  tilt: 0, // degrees
  turn: 0, // degrees around the upright axis
  nod: 0,
  lookX: 0,
  lookY: 0,
  lidL: 0.25,
  lidR: 0.25,
  cheek: 0,
  eye: 1, // eye size
};

/** Each value follows its goal on a spring of its own. */
const STIFFNESS = {
  lidL: 620,
  lidR: 620,
  cheek: 420,
  lookX: 170,
  lookY: 170,
  turn: 110,
  nod: 110,
  tilt: 90,
  eye: 240,
  y: 220,
  squash: 280,
};
const DAMPING = { y: 0.7, squash: 0.5 };

// oxlint-disable-next-line no-unused-vars -- the screens create them
class Face {
  /** `id` is the avatar's element; `seed` keeps avatars from blinking together. */
  constructor(id, seed) {
    const root = document.getElementById(id);
    this.body = root.querySelector("[data-b]");
    this.eyes = [...root.querySelectorAll("[data-e]")];
    this.shape = Number(root.dataset.shape) || 0;
    this.now = { ...REST };
    this.v = {};
    for (const key in REST) this.v[key] = 0;
    this.state = "Idle";
    this.t = 0;
    this.since = 0;
    this.nextBlink = 1.2 + seed;
    this.nextLook = 0.9 + seed;
    this.blinkUntil = 0; // blink until
    this.glanceX = 0;
    this.glanceY = 0;
    this.smileUntil = 0;
  }

  set(state) {
    if (state === this.state) return;
    this.state = state;
    this.since = this.t;
    this.v.squash -= 0.25;
    if (state !== "Asleep") this.blinkUntil = this.t + 0.11;
  }

  /** A tap: a small squash and a smile. */
  poke() {
    this.v.squash -= 1.1;
    this.smileUntil = this.t + 0.9;
  }

  look(x, y) {
    this.glanceX = x;
    this.glanceY = y;
    this.nextLook = this.t + 2;
  }

  goal() {
    const g = { ...REST };
    const t = this.t;
    const since = t - this.since;
    g.squash = 1 + 0.005 * Math.sin(t * 1.7); // breathing
    switch (this.state) {
      case "Idle":
        g.lookX = this.glanceX;
        g.lookY = this.glanceY;
        break;
      case "Listening":
        g.lidL = g.lidR = 0.02;
        g.tilt = 2;
        g.eye = 1.03 + 0.03 * Math.abs(Math.sin(t * 4.7) * Math.sin(t * 1.6));
        break;
      case "Thinking": {
        const sway = Math.sin(t * 0.9);
        g.lookX = 9 * sway;
        g.lookY = -5;
        g.lidL = 0.25 - 0.15 * sway;
        g.lidR = 0.25 + 0.15 * sway;
        break;
      }
      case "Working":
        g.lookX = [-9, -3, 3, 9][Math.floor(t * 1.8) % 4]; // reading along a line
        g.lookY = 3;
        g.lidL = g.lidR = 0.42;
        break;
      case "Needs you":
        g.lidL = g.lidR = 0;
        g.eye = 1.1;
        g.lookY = -2;
        g.y = -4 * Math.max(0, Math.sin(t * 2.6));
        break;
      case "Done":
        g.lidL = g.lidR = 0;
        g.cheek = 0.52;
        g.y = since < 0.4 ? -6 * Math.sin((since / 0.4) * Math.PI) : 0;
        break;
      case "Asleep":
        g.lidL = g.lidR = 0.87;
        g.squash = 0.965 + 0.012 * Math.sin(t * 1.05);
        g.lookY = 1;
        break;
    }
    if (t < this.smileUntil && this.state !== "Asleep") {
      g.lidL = g.lidR = 0;
      g.cheek = 0.52;
    }
    if (t < this.blinkUntil) {
      g.lidL = g.lidR = 0.9;
      g.cheek = 0;
    }
    g.turn = g.lookX * 1.3;
    g.nod = -g.lookY * 0.9;
    return g;
  }

  /** One frame. `still` is reduced motion: the pose for the state, with nothing moving. */
  step(dt, still) {
    if (!still) this.t += dt;
    const t = this.t;
    if (still) {
      this.glanceX = this.glanceY = this.blinkUntil = 0;
    } else {
      if (t > this.nextBlink) {
        this.blinkUntil = t + 0.1;
        this.nextBlink = t + (Math.random() < 0.18 ? 0.26 : 2.2 + Math.random() * 3.8);
      }
      if (t > this.nextLook) {
        const ahead = Math.random() < 0.4;
        this.glanceX = ahead ? 0 : (Math.random() * 2 - 1) * 9;
        this.glanceY = ahead ? 0 : (Math.random() * 2 - 1) * 6;
        this.nextLook = t + 1.3 + Math.random() * 2.8;
      }
    }
    const g = this.goal();
    if (still) {
      this.now = { ...g, y: 0, squash: 1 };
      for (const key in REST) this.v[key] = 0;
    } else {
      const h = dt / 2; // two half steps keep the stiff springs stable
      for (const key in g) {
        for (let i = 0; i < 2; i++) {
          const k = STIFFNESS[key];
          const drag = 2 * (DAMPING[key] ?? 0.9) * Math.sqrt(k);
          this.v[key] += ((g[key] - this.now[key]) * k - drag * this.v[key]) * h;
          this.now[key] += this.v[key] * h;
        }
      }
    }
    this.draw();
  }

  draw() {
    const p = this.now;
    const squash = Math.max(0.8, p.squash);
    this.body.style.transform =
      `perspective(900px) translateY(${(p.y / 2.3).toFixed(2)}%) rotateZ(${p.tilt.toFixed(2)}deg) ` +
      `rotateY(${p.turn.toFixed(2)}deg) rotateX(${p.nod.toFixed(2)}deg) ` +
      `scale(${(1 / Math.sqrt(squash)).toFixed(4)},${squash.toFixed(4)})`;
    const y = EYE_Y[this.shape] + p.lookY;
    this.eyes.forEach((eye, i) => {
      eye.setAttribute(
        "d",
        eyePath(EYE_X[i] + p.lookX, y, EYE_RADIUS * p.eye, i === 0 ? p.lidL : p.lidR, p.cheek),
      );
    });
  }
}

/** The circle at (x, y), cut flat `lid` of its height from the top and `cheek` from the bottom. */
function eyePath(x, y, r, lid, cheek) {
  const top = Math.max(0, Math.min(0.9, lid));
  const bottom = Math.max(0, Math.min(0.9 - top, cheek));
  const y1 = y - r + 2 * r * top;
  const y2 = y + r - 2 * r * bottom;
  const half = (at) => Math.sqrt(Math.max(0, r * r - (at - y) ** 2));
  const w1 = half(y1);
  const w2 = half(y2);
  const n = (value) => value.toFixed(2);
  return (
    `M${n(x - w1)} ${n(y1)}L${n(x + w1)} ${n(y1)}A${n(r)} ${n(r)} 0 0 1 ${n(x + w2)} ${n(y2)}` +
    `L${n(x - w2)} ${n(y2)}A${n(r)} ${n(r)} 0 0 1 ${n(x - w1)} ${n(y1)}Z`
  );
}

/** One frame loop for every avatar on the screen, never one each. The browser stops it in a hidden tab. */
// oxlint-disable-next-line no-unused-vars -- the screens call it
function run(owner, faces, each) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let last = performance.now();
  let clock = 0;
  const tick = (now) => {
    // The first frame's time can be before `performance.now()`: a negative step would break "Working" for good.
    const dt = Math.max(0, Math.min(0.033, (now - last) / 1000));
    last = now;
    clock += dt;
    each?.(clock, reduced.matches);
    for (const face of faces) face.step(dt, reduced.matches);
    owner.raf = requestAnimationFrame(tick);
  };
  owner.raf = requestAnimationFrame(tick);
}
