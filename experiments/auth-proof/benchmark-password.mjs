// Disposable accounts only. The same OWASP 32 MiB parameters run in the control and Better Auth.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

export const profile = { N: 32768, r: 8, p: 3, maxmem: 2 ** 26 };
function derive(password, salt) {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, 64, profile, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}
export const benchmarkPassword = {
  async hash(password) {
    const salt = randomBytes(16).toString("hex");
    return salt + ":" + (await derive(password, salt)).toString("hex");
  },
  async verify({ hash, password }) {
    const [salt, encoded] = hash.split(":");
    const expected = Buffer.from(encoded ?? "", "hex");
    return expected.length === 64 && timingSafeEqual(expected, await derive(password, salt));
  },
};
