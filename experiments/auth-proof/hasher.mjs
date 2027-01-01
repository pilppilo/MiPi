// The password hash in a Durable Object of its own (MDIST-39). It takes about 0.2 s of CPU and holds its object's only
// thread. Done in the sign-in object, every session check waits for it. This one keeps nothing and knows no sessions.
import { DurableObject } from "cloudflare:workers";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { benchmarkPassword } from "./benchmark-password.mjs";

/** A hasher that doesn't answer must not keep the next password waiting for good. */
const ANSWER_MS = 10_000;

export class Hasher extends DurableObject {
  #work =
    this.env.HASH === "owasp" ? benchmarkPassword : { hash: hashPassword, verify: verifyPassword };
  /** `lab`: wait this long first, or stop as a crash would. No installation has it. */
  async #first(lab) {
    if (lab === "crash") this.ctx.abort("Stopped by the lab");
    if (lab !== undefined) await new Promise((resolve) => setTimeout(resolve, Number(lab)));
  }
  async hash(password, lab) {
    await this.#first(lab);
    return this.#work.hash(password);
  }
  async verify(given, lab) {
    await this.#first(lab);
    return this.#work.verify(given);
  }
}

/** What Better Auth is given in place of its own hash. It throws when the hasher fails, so nobody gets in. */
export function hashApart(hasher, { lab = () => undefined, answerMs = ANSWER_MS } = {}) {
  const ask = async (method, given) => {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The hasher didn't answer")), answerMs);
    });
    // A stub that failed stays broken, so each call gets its own.
    const call = hasher.getByName("owner")[method](given, lab());
    return await Promise.race([call, late]).finally(() => clearTimeout(timer));
  };
  return { hash: (password) => ask("hash", password), verify: (given) => ask("verify", given) };
}
