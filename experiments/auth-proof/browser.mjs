import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { build } from "esbuild";
import { origin } from "./auth.mjs";

// Exercise secure-origin WebAuthn without DNS, certificates or a real device.
export async function browser(send, session) {
  const { outputFiles } = await build({
    entryPoints: ["client.jsx"],
    bundle: true,
    write: false,
    minify: true,
  });
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || "msedge",
    headless: true,
  });
  try {
    const context = await browser.newContext();
    const [name, value] = session.cookie.split(";")[0].split("=");
    await context.addCookies([
      { name, value, url: origin, httpOnly: true, secure: true, sameSite: "Lax" },
    ]);
    const page = await context.newPage();
    const dev = await context.newCDPSession(page);
    await dev.send("WebAuthn.enable");
    await dev.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    await page.route("**/*", async (route) => {
      const r = route.request();
      if (r.url() === origin + "/")
        return route.fulfill({
          contentType: "text/html",
          body: "<body><script src='/client.js'></script>",
        });
      if (r.url() === origin + "/client.js")
        return route.fulfill({ contentType: "text/javascript", body: outputFiles[0].text });
      if (!r.url().startsWith(origin + "/api/auth/")) return route.abort();
      const response = await send(
        new Request(r.url(), {
          method: r.method(),
          body: r.postData(),
          headers: await r.allHeaders(),
        }),
      );
      const headers = { "content-type": "application/json" };
      if (response.headers.has("set-cookie"))
        headers["set-cookie"] = response.headers.getSetCookie().join("\n");
      return route.fulfill({ status: response.status, headers, body: await response.text() });
    });
    await page.goto(origin);
    await page.getByRole("button").click();
    await page.waitForFunction(
      () => document.querySelector("button").textContent !== "ready",
      undefined,
      { timeout: 20000 },
    );
    assert.equal(await page.getByRole("button").textContent(), "passed");
    console.log(
      "Bundled React + virtual passkey enrollment, sign-in and replay denial passed",
      browser.version(),
    );
  } finally {
    await browser.close();
  }
}
