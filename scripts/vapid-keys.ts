/**
 * `pnpm vapid:keys` (MIPI-134): a fresh VAPID key pair for one lane's Web Push. Prints the public key (a GitHub
 * Environment variable) and the private key (an Environment secret). Make one pair per lane; nothing is written.
 */
import { Buffer } from "node:buffer";

const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
  "sign",
  "verify",
]);
const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString(
  "base64url",
);
const privateKey = (await crypto.subtle.exportKey("jwk", pair.privateKey)).d;
if (privateKey === undefined) throw new Error("The private key didn't export");
process.stdout.write(
  [
    "One lane's Web Push keys. Keep the private key secret.",
    `VAPID_PUBLIC_KEY=${publicKey}`,
    `VAPID_PRIVATE_KEY=${privateKey}`,
    "",
  ].join("\n"),
);
