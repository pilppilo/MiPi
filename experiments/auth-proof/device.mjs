// A software passkey for the cost test: made-up keys, user verification always on. Never use this for a real account.
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { origin } from "./auth.mjs";

const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const sha = (value) => createHash("sha256").update(value).digest();

// Just enough CBOR for a "none" attestation and an ES256 public key.
function head(type, n) {
  if (n < 24) return Buffer.from([(type << 5) | n]);
  if (n < 256) return Buffer.from([(type << 5) | 24, n]);
  return Buffer.from([(type << 5) | 25, n >> 8, n & 255]);
}
function cbor(value) {
  if (typeof value === "number") return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === "string")
    return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([
    head(5, value.size),
    ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)]),
  ]);
}

/** `address` is the page's own, which the browser puts under each signature. */
export function device(rpID, address = origin) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const id = randomBytes(16);
  let counter = 0;
  const authData = (flags, extra = Buffer.alloc(0)) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++counter);
    return Buffer.concat([sha(rpID), Buffer.from([flags]), count, extra]);
  };
  const client = (type, challenge) =>
    Buffer.from(JSON.stringify({ type, challenge, origin: address, crossOrigin: false }));
  const credential = (response) => ({
    id: b64(id),
    rawId: b64(id),
    type: "public-key",
    clientExtensionResults: {},
    response,
  });
  return {
    register({ challenge }) {
      const key = cbor(
        new Map([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, Buffer.from(x, "base64url")],
          [-3, Buffer.from(y, "base64url")],
        ]),
      );
      const attested = Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, key]);
      return credential({
        clientDataJSON: b64(client("webauthn.create", challenge)),
        attestationObject: b64(
          cbor(
            new Map([
              ["fmt", "none"],
              ["attStmt", new Map()],
              ["authData", authData(0x45, attested)],
            ]),
          ),
        ),
        transports: ["internal"],
      });
    },
    sign({ challenge }) {
      const data = client("webauthn.get", challenge);
      const auth = authData(0x05);
      const signature = createSign("sha256")
        .update(Buffer.concat([auth, sha(data)]))
        .sign(privateKey);
      return credential({
        clientDataJSON: b64(data),
        authenticatorData: b64(auth),
        signature: b64(signature),
      });
    },
  };
}
