// Runs inside the network-isolated smoke container only. Look at the same x11vnc framebuffer
// as Workbench, independently of DevTools. A CDP screenshot would also pass for a hidden tab.
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { CdpConnection } from "./cdp.ts";
import { attachToPage, navigate } from "./page-actions.ts";

async function watchDesktop() {
  const socket = connect(5900, "127.0.0.1");
  socket.setTimeout(8000, () => socket.destroy(new Error("VNC stopped responding")));
  const read = async (length) => {
    for (;;) {
      const bytes = socket.read(length);
      if (bytes) return bytes;
      if (socket.readableEnded) throw new Error("VNC disconnected");
      await once(socket, "readable");
    }
  };
  // RFB 3.3, no authentication on the image's loopback socket, shared desktop.
  await read(12);
  socket.write("RFB 003.003\n");
  assert.equal((await read(4)).readUInt32BE(), 1);
  socket.write(Buffer.from([1]));
  const init = await read(24);
  await read(init.readUInt32BE(20));
  const width = init.readUInt16BE(0);
  const height = init.readUInt16BE(2);
  // SetPixelFormat: little-endian BGRX. SetEncodings: raw rectangles only.
  socket.write(Buffer.from([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]));
  socket.write(Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]));
  const click = async () => {
    // Real RFB PointerEvents update focus through X, just as owner input does.
    const pointer = Buffer.alloc(6);
    pointer[0] = 5;
    pointer.writeUInt16BE(width >> 1, 2);
    pointer.writeUInt16BE(height >> 1, 4);
    for (const mask of [1, 0]) {
      pointer[1] = mask;
      socket.write(Buffer.from(pointer));
    }
    await delay(150);
  };
  const visible = async (color) => {
    const samples = new Set();
    for (let i = 0; i < 50; i++) {
      await delay(100);
      const x = Math.floor(width * (i % 2 ? 0.3 : 0.7));
      const y = Math.floor(height * (i % 3 ? 0.65 : 0.45));
      let actual;
      const request = Buffer.from([3, 0, 0, 0, 0, 0, 0, 1, 0, 1]);
      request.writeUInt16BE(x, 2);
      request.writeUInt16BE(y, 4);
      socket.write(request);
      let type = (await read(1))[0];
      while (type === 2 || type === 3) {
        // Bell has no payload. Skip the ServerCutText header and clipboard bytes.
        if (type === 3) {
          const length = (await read(7)).readUInt32BE(3);
          if (length) await read(length);
        }
        type = (await read(1))[0];
      }
      assert.equal(type, 0);
      const count = (await read(3)).readUInt16BE(1);
      for (let j = 0; j < count; j++) {
        const rect = await read(12);
        assert.equal(rect.readInt32BE(8), 0);
        const width = rect.readUInt16BE(4);
        const height = rect.readUInt16BE(6);
        const pixels = await read(width * height * 4);
        const dx = x - rect.readUInt16BE(0);
        const dy = y - rect.readUInt16BE(2);
        if (dx >= 0 && dx < width && dy >= 0 && dy < height)
          actual = pixels.readUIntLE((dy * width + dx) * 4, 3);
      }
      samples.add(actual?.toString(16));
      if (actual === color) return;
    }
    const { targetInfos } = await cdp.send("Target.getTargets");
    console.error(
      "VNC samples",
      [...samples],
      "targets",
      targetInfos.map(({ type, title, subtype }) => [type, title, subtype]),
    );
    assert.fail("Desktop did not show " + color.toString(16));
  };
  return { visible, click };
}

const page = (color) =>
  "data:text/html," +
  encodeURIComponent(
    "<title>swatch-" +
      color.toString(16) +
      "</title><body style='background:#" +
      color.toString(16) +
      "'>",
  );
const { webSocketDebuggerUrl } = await (await fetch("http://127.0.0.1:9222/json/version")).json();
async function connectBrowser() {
  const socket = new WebSocket(webSocketDebuggerUrl);
  await once(socket, "open");
  return new CdpConnection(socket);
}
const { visible, click } = await watchDesktop();
const agent = 0x228844;
const owner = 0xcc4422;
let cdp = await connectBrowser();
if (process.argv[2] === "verify") {
  await visible(agent);
  cdp.close();
  process.exit(0);
}
const first = await attachToPage(cdp);
const loaded = await navigate(cdp, first.sessionId, page(agent));
assert.equal(loaded.url, page(agent));
console.error("Loaded synthetic page", loaded.title);
await visible(agent);
for (const newWindow of [false, true]) {
  // During takeover the owner leaves another tab or window in front. The next tool
  // connects afresh and must bring the saved target back without closing the owner's.
  console.error("Checking takeover", newWindow ? "window" : "tab");
  const other = await cdp.send("Target.createTarget", { url: page(owner), newWindow });
  await visible(owner);
  await click();
  cdp.close();
  cdp = await connectBrowser();
  const resumed = await attachToPage(cdp, first.targetId);
  assert.equal(resumed.targetId, first.targetId);
  await visible(agent);
  if (newWindow) {
    await cdp.send("Target.activateTarget", { targetId: other.targetId });
    await visible(owner);
    await click();
  } else {
    await cdp.send("Target.closeTarget", { targetId: other.targetId });
  }
}
cdp.close();
process.exit(0);
