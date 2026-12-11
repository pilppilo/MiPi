/**
 * What a Browser view (noVNC) sends to the VNC server, read as the stream it is (MIPI-118 PR 3c review).
 *
 * RFB is a byte stream that WebSocket frames only carry: a message can be split across frames, and one frame can hold
 * several. So each view keeps one `ViewerStream`: it follows the client's side of the handshake and then every message,
 * across frames, and hands on only whole messages. While the owner only watches, their input messages are left out
 * without breaking the stream around them, so a view can also turn view-only between two messages (a hand-back) and
 * stay in step with the server.
 *
 * Anything it can't read (an unknown message, a security type other than None, a text frame, a message too large) is
 * never guessed at: the stream is marked unreadable, and the sandbox closes a watching view rather than pass it on.
 *
 * The VNC server is x11vnc with `-nopw` (`image/start.sh`), so the only security type is None (RFC 6143, 7.1-7.3).
 * Shared by nothing else: it imports nothing.
 */

/**
 * What one frame added to the stream:
 *
 * - `read`: the bytes to send on (whole messages only), and whether it held input.
 * - `unreadable`: the stream can't be read any more. `unsent` is everything taken and not sent on, in order: what was
 *   held from earlier frames as well as this frame, so a view the owner controls can pass it all on and stay in step.
 */
export type ViewerRead =
  | { readonly kind: "read"; readonly forward: Uint8Array; readonly input: boolean }
  | { readonly kind: "unreadable"; readonly unsent: readonly (Uint8Array | string)[] };

/** The longest message kept while it arrives in pieces: a clipboard larger than this is refused. */
export const MAX_VIEWER_MESSAGE_BYTES = 1024 * 1024;

const PROTOCOL_VERSION_BYTES = 12;
const SECURITY_NONE = 1;

type Phase = "version" | "security" | "init" | "messages" | "unreadable";

/** A message's length once enough of it has arrived to tell, `undefined` until then, or `"unknown"`. */
type Length = number | undefined | "unknown";

/** The client messages noVNC sends, by type: how long each is, and whether it is the owner's input. */
function messageOf(bytes: Uint8Array, at: number): { length: Length; input: boolean } {
  const available = bytes.length - at;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (header: number, total: () => number): Length =>
    available < header ? undefined : total();
  switch (bytes[at]) {
    case 0: // SetPixelFormat
      return { length: 20, input: false };
    case 2: // SetEncodings: a count of 4-byte encodings
      return { length: need(4, () => 4 + 4 * view.getUint16(at + 2)), input: false };
    case 3: // FramebufferUpdateRequest
      return { length: 10, input: false };
    case 4: // KeyEvent
      return { length: 8, input: true };
    case 5: // PointerEvent
      return { length: 6, input: true };
    case 6: // ClientCutText: a signed length, negative for the extended clipboard
      return { length: need(8, () => 8 + Math.abs(view.getInt32(at + 4))), input: true };
    case 150: // EnableContinuousUpdates
      return { length: 10, input: false };
    case 248: // ClientFence: a payload of up to 64 bytes
      return { length: need(9, () => 9 + (bytes[at + 8] ?? 0)), input: false };
    case 250: // xvp (shut down, reboot): the owner's to ask
      return { length: 4, input: true };
    case 251: // SetDesktopSize: resizes the browser's screen, so the owner's to ask
      return { length: need(8, () => 8 + 16 * (bytes[at + 6] ?? 0)), input: true };
    case 255: // QEMU client messages: only the extended key event (subtype 0) is known
      return available < 2
        ? { length: undefined, input: true }
        : bytes[at + 1] === 0
          ? { length: 12, input: true }
          : { length: "unknown", input: true };
    default:
      return { length: "unknown", input: true };
  }
}

export class ViewerStream {
  #phase: Phase = "version";
  #pending = new Uint8Array(0);

  /** Whether the stream became unreadable: nothing more can be sent on from a view that must not carry input. */
  get unreadable(): boolean {
    return this.#phase === "unreadable";
  }

  /**
   * Takes one frame from the view. With `allowInput` false, input messages are left out of what is sent on. Once the
   * stream can't be read, the caller decides: pass `unsent` on for a view the owner controls, close a watching one.
   */
  take(data: ArrayBuffer | string, allowInput: boolean): ViewerRead {
    if (this.#phase === "unreadable") {
      return {
        kind: "unreadable",
        unsent: [typeof data === "string" ? data : new Uint8Array(data)],
      };
    }
    if (typeof data === "string") return this.#unreadable([this.#pending, data]);
    const bytes = concat(this.#pending, new Uint8Array(data));
    const out: Uint8Array[] = [];
    let input = false;
    let at = 0;
    while (at < bytes.length) {
      let length: Length;
      let isInput = false;
      switch (this.#phase) {
        case "version":
          length = PROTOCOL_VERSION_BYTES;
          break;
        case "security":
        case "init":
          length = 1;
          break;
        case "messages": {
          const message = messageOf(bytes, at);
          length = message.length;
          isInput = message.input;
          break;
        }
        default: {
          const _: never = this.#phase;
          return _;
        }
      }
      if (
        length === "unknown" ||
        (typeof length === "number" && length > MAX_VIEWER_MESSAGE_BYTES)
      ) {
        // Nothing of this frame was sent on yet: hand back all it took, held bytes included.
        return this.#unreadable([bytes]);
      }
      if (length === undefined || at + length > bytes.length) break;
      const message = bytes.subarray(at, at + length);
      if (!this.#advance(message)) return this.#unreadable([bytes]);
      if (isInput) input = true;
      if (!isInput || allowInput) out.push(message);
      at += length;
    }
    if (bytes.length - at > MAX_VIEWER_MESSAGE_BYTES) return this.#unreadable([bytes]);
    this.#pending = bytes.slice(at);
    return { kind: "read", forward: concat(...out), input };
  }

  /** Moves the handshake on past one of its pieces; false when the piece isn't one MiPi's server can accept. */
  #advance(message: Uint8Array): boolean {
    switch (this.#phase) {
      case "version": {
        const text = new TextDecoder().decode(message);
        const match = /^RFB 003\.(\d{3})\n$/.exec(text);
        if (match === null) return false;
        // 3.3 has the server choose the security type; 3.7 and 3.8 have the client choose it.
        this.#phase = Number(match[1]) >= 7 ? "security" : "init";
        return true;
      }
      case "security":
        if (message[0] !== SECURITY_NONE) return false;
        this.#phase = "init";
        return true;
      case "init":
        this.#phase = "messages";
        return true;
      case "messages":
        return true;
      case "unreadable":
        return false;
      default: {
        const _: never = this.#phase;
        return _;
      }
    }
  }

  #unreadable(unsent: readonly (Uint8Array | string)[]): ViewerRead {
    this.#phase = "unreadable";
    this.#pending = new Uint8Array(0);
    return {
      kind: "unreadable",
      unsent: unsent.filter((part) => typeof part === "string" || part.length > 0),
    };
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
