import { agentObjectId } from "../../../lib/identity.ts";
import { parseVaultKey, vaultKeyFingerprint } from "../../../lib/vault-key.ts";

const encoder = new TextEncoder();
const CHUNK = 1024 * 1024;
export const MAX_PROFILE_ARCHIVE_BYTES = 50 * CHUNK;
const MAGIC = encoder.encode("MIPB");
const HEADER = 25;
const SCRIPT = "/usr/local/bin/profile-sync.sh";
/** `profile-sync.sh prepare` exits with this when Chromium never launched: nothing new to save. */
const PREPARE_NOT_STARTED = 3;
type Bytes = Uint8Array<ArrayBuffer>;

export async function profilePath(owner: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(owner)));
  return (
    "profiles/v1/" + Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("") + ".enc"
  );
}

async function derive(raw: Uint8Array, path: string) {
  // A copy for importKey, zeroed once imported, like the Vault's own key handling (vault.ts).
  const copy = new Uint8Array(raw);
  let material: CryptoKey;
  try {
    material = await crypto.subtle.importKey("raw", copy, "HKDF", false, ["deriveKey"]);
  } finally {
    copy.fill(0);
  }
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(path),
      info: encoder.encode("mipi-browser-profile:v1"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function parameters(header: Bytes, path: string, index: number, final: boolean) {
  const iv = header.slice(5, 17);
  const counter = new DataView(iv.buffer);
  counter.setUint32(8, counter.getUint32(8) ^ index);
  const context = encoder.encode(JSON.stringify([path, index, final]));
  const additionalData = new Uint8Array(HEADER + context.length);
  additionalData.set(header);
  additionalData.set(context, HEADER);
  return { name: "AES-GCM", iv, additionalData };
}

// Exec and R2 can split a frame anywhere. Never buffer the whole profile.
function source(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let pending: Uint8Array = new Uint8Array();
  return async (size: number) => {
    const result = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      if (!pending.length) {
        const read = await reader.read();
        if (read.done) throw new Error("Incomplete profile");
        pending = read.value;
      }
      const count = Math.min(size - offset, pending.length);
      result.set(pending.subarray(0, count), offset);
      pending = pending.subarray(count);
      offset += count;
    }
    if (!size && (pending.length || !(await reader.read()).done))
      throw new Error("Trailing profile data");
    return result;
  };
}

function wireSize(size: number) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PROFILE_ARCHIVE_BYTES)
    throw new Error("Invalid profile size");
  return HEADER + size + 20 * Math.ceil(size / CHUNK);
}

export async function encryptProfile(
  input: ReadableStream<Uint8Array>,
  size: number,
  path: string,
  raw: Uint8Array,
  output: WritableStream<Uint8Array>,
  exit: Promise<number>,
) {
  const writer = output.getWriter();
  const reader = input.getReader();
  try {
    wireSize(size);
    const key = await derive(raw, path);
    const header = new Uint8Array(HEADER);
    header.set(MAGIC);
    header[4] = 1;
    crypto.getRandomValues(header.subarray(5, 17));
    const view = new DataView(header.buffer);
    view.setUint32(17, CHUNK);
    view.setUint32(21, size);
    await writer.write(header);
    const read = source(reader);
    for (let index = 0, left = size; left > 0; index++, left -= CHUNK) {
      const final = left <= CHUNK;
      const plain = await read(Math.min(CHUNK, left));
      if (final) {
        await read(0);
        if ((await exit) !== 0) throw new Error("Profile export failed");
      }
      const data = await crypto.subtle.encrypt(parameters(header, path, index, final), key, plain);
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, data.byteLength);
      await writer.write(length);
      await writer.write(new Uint8Array(data));
    }
    await writer.close();
  } catch (error) {
    await Promise.allSettled([reader.cancel(error), writer.abort(error)]);
    throw error;
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

export async function decryptProfile(
  input: ReadableStream<Uint8Array>,
  path: string,
  raw: Uint8Array,
  previous: Uint8Array | undefined,
  output: WritableStream<Uint8Array>,
) {
  const writer = output.getWriter();
  const reader = input.getReader();
  try {
    const read = source(reader);
    const header = await read(HEADER);
    const view = new DataView(header.buffer);
    if (!MAGIC.every((b, i) => header[i] === b) || header[4] !== 1 || view.getUint32(17) !== CHUNK)
      throw new Error("Invalid profile version");
    const size = view.getUint32(21);
    wireSize(size);
    let key = await derive(raw, path);
    for (let index = 0, left = size; left > 0; index++, left -= CHUNK) {
      const final = left <= CHUNK;
      const length = new DataView((await read(4)).buffer).getUint32(0);
      if (length !== Math.min(CHUNK, left) + 16) throw new Error("Invalid profile frame");
      const data = await read(length);
      const params = parameters(header, path, index, final);
      let plain: ArrayBuffer;
      try {
        plain = await crypto.subtle.decrypt(params, key, data);
      } catch (error) {
        if (index !== 0 || !previous) throw error;
        key = await derive(previous, path);
        plain = await crypto.subtle.decrypt(params, key, data);
      }
      if (final) await read(0);
      await writer.write(new Uint8Array(plain));
    }
    await writer.close();
  } catch (error) {
    await Promise.allSettled([reader.cancel(error), writer.abort(error)]);
    throw error;
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

export async function restoreProfile(env: Env, container: Container, signal: AbortSignal) {
  const bucket = env.BROWSER_PROFILES;
  const current = parseVaultKey(env.MIPI_VAULT_KEY);
  if (!bucket || current.kind !== "key") return false;
  const path = await profilePath(agentObjectId(env));
  const object = await bucket.get(path);
  if (!object) return false;
  const previous = parseVaultKey(env.MIPI_VAULT_KEY_PREVIOUS);

  try {
    const child = await container.exec([SCRIPT, "restore"], {
      user: "browser",
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      signal,
    });
    if (!child.stdin) throw new Error("Missing profile input");
    const [, code] = await Promise.all([
      decryptProfile(
        object.body,
        path,
        current.bytes,
        previous.kind === "key" ? previous.bytes : undefined,
        child.stdin,
      ),
      child.exitCode,
    ]);
    if (code !== 0) throw new Error("Profile restore failed");
    return true;
  } catch (error) {
    if (!object.body.locked) await object.body.cancel().catch(() => {});
    throw error;
  }
}

export async function saveProfile(env: Env, container: Container, signal: AbortSignal) {
  const bucket = env.BROWSER_PROFILES;
  const current = parseVaultKey(env.MIPI_VAULT_KEY);
  if (!bucket || current.kind !== "key") return;
  const path = await profilePath(agentObjectId(env));
  // R2 requires a known length. Size the compressed archive on container disk.
  const options = { user: "browser", signal, stdout: "pipe", stderr: "ignore" } as const;
  const prepare = await container.exec([SCRIPT, "prepare"], options);
  const result = await prepare.output();
  // 3: Chromium never launched (a stop right after start), so the backup in R2 is still current.
  if (result.exitCode === PREPARE_NOT_STARTED) return;
  if (result.exitCode !== 0) throw new Error("Profile archive failed");
  const size = Number(new TextDecoder().decode(result.stdout));
  const pipe = new FixedLengthStream(wireSize(size));
  const keyFingerprint = await vaultKeyFingerprint(current.bytes);
  const child = await container.exec([SCRIPT, "save"], options);
  if (!child.stdout) throw new Error("Missing profile stream");
  await Promise.all([
    encryptProfile(child.stdout, size, path, current.bytes, pipe.writable, child.exitCode),
    bucket.put(path, pipe.readable, {
      customMetadata: {
        version: "1",
        keyFingerprint,
        savedAt: new Date().toISOString(),
        archiveBytes: String(size),
      },
    }),
  ]);
}
