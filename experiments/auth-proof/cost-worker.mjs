import { benchmarkPassword, profile } from "./benchmark-password.mjs";
import { pbkdf2, scrypt } from "node:crypto";
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { Profile } from "./worker.mjs";
import { origin } from "./auth.mjs";

// One piece of work, so a limit can be tied to where it ran and what it did.
const salt = new Uint8Array(16);
const work = {
  none: async () => {},
  // The same native hash as the measured sign-in.
  scrypt: () =>
    new Promise((resolve, reject) =>
      scrypt("example", salt, 64, profile, (error, key) => (error ? reject(error) : resolve(key))),
    ),
  "scrypt-js": () => scryptAsync("example", salt, { ...profile, dkLen: 64 }),
  // The server half of MDIST-8's draft, which hashes most of the password in the browser.
  pbkdf2: () =>
    new Promise((resolve, reject) =>
      pbkdf2("example", salt, 100_000, 32, "sha256", (error, key) =>
        error ? reject(error) : resolve(key),
      ),
    ),
};

async function run(url) {
  const name = url.pathname.split("/")[3];
  if (!Object.hasOwn(work, name)) return new Response(null, { status: 404 });
  await work[name]();
  return new Response("ok");
}

export default {
  async fetch(request, env) {
    if (request.headers.get("x-lab") !== env.LAB) return new Response(null, { status: 404 });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/lab/worker/")) return run(url);
    // The proof's sign-in accepts only its own made-up address.
    const inner = new Request(origin + url.pathname + url.search, request);
    inner.headers.delete("x-lab");
    return env.AUTH.getByName("profile").fetch(inner);
  },
};

export class CostProfile extends Profile {
  constructor(ctx, env) {
    super(ctx, env, benchmarkPassword);
  }
  async fetch(request) {
    const url = new URL(request.url);
    return url.pathname.startsWith("/lab/object/") ? run(url) : super.fetch(request);
  }
}
