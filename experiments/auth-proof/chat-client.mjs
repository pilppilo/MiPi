// A chat client for the safety tests, down to the frames: it sees the status of a refused chat, and it can go on
// sending after it was told to close, as a client that isn't MiPi's might.
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { request as secureRequest } from "node:https";
import { origin } from "./auth.mjs";

const TEXT = 1;
const CLOSE = 8;

function frame(opcode, payload) {
  const mask = randomBytes(4);
  const size =
    payload.length < 126
      ? Buffer.from([0x80 | payload.length])
      : Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 255]);
  const body = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
  return Buffer.concat([Buffer.from([0x80 | opcode]), size, mask, body]);
}

/** The frames at the start of `bytes`, and what is left. The server sends whole messages, unmasked. */
function read(bytes) {
  const frames = [];
  for (;;) {
    if (bytes.length < 2) return { frames, rest: bytes };
    let size = bytes[1] & 127;
    let start = 2;
    if (size === 126) {
      if (bytes.length < 4) return { frames, rest: bytes };
      size = bytes.readUInt16BE(2);
      start = 4;
    } else if (size === 127) {
      if (bytes.length < 10) return { frames, rest: bytes };
      size = Number(bytes.readBigUInt64BE(2));
      start = 10;
    }
    if (bytes.length < start + size) return { frames, rest: bytes };
    frames.push({ opcode: bytes[0] & 15, payload: bytes.subarray(start, start + size) });
    bytes = bytes.subarray(start + size);
  }
}

/**
 * Opens a chat. `status` is 101, or that of the refusal. `events` holds what the server sent, `closed` the close code
 * once there is one. `polite: false` never answers a close and keeps its side open.
 */
export function openChat(url, cookie, { headers = {}, polite = true, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    const asked = (url.startsWith("https:") ? secureRequest : request)(url, {
      headers: {
        origin,
        cookie,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        ...headers,
      },
    });
    asked.on("error", reject);
    asked.on("response", (response) => {
      response.resume();
      resolve({ status: response.statusCode });
    });
    asked.on("upgrade", (response, socket, first) => {
      const chat = {
        status: response.statusCode,
        events: [],
        closed: undefined,
        send: (command) => socket.write(frame(TEXT, Buffer.from(JSON.stringify(command)))),
        end: () => socket.destroy(),
      };
      let left = Buffer.alloc(0);
      const take = (bytes) => {
        const { frames, rest } = read(Buffer.concat([left, bytes]));
        left = rest;
        for (const { opcode, payload } of frames) {
          if (opcode === TEXT) {
            const event = JSON.parse(payload.toString());
            chat.events.push(event);
            onEvent?.(event);
          }
          if (opcode !== CLOSE) continue;
          // A close without a code is 1005 by the protocol.
          chat.closed = payload.length < 2 ? 1005 : payload.readUInt16BE(0);
          if (polite) socket.end(frame(CLOSE, payload));
        }
      };
      socket.on("data", take);
      socket.on("error", () => {});
      take(first);
      resolve(chat);
    });
    asked.end();
  });
}
