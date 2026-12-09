/** The browser's `Platform` (COD-245): storage that fails or is switched off is just empty, never a throw. */
import { afterEach, expect, it, vi } from "vitest";
import { webPlatform } from "../src/client/platform/web.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps values in localStorage", () => {
  const items = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    },
  });
  expect(webPlatform.storage.get("a")).toBeUndefined();
  webPlatform.storage.set("a", "1");
  expect(webPlatform.storage.get("a")).toBe("1");
  webPlatform.storage.remove("a");
  expect(webPlatform.storage.get("a")).toBeUndefined();
});

it("never throws when storage refuses or is blocked", () => {
  const refuse = () => {
    throw new Error("full");
  };
  vi.stubGlobal("window", {
    localStorage: { getItem: refuse, setItem: refuse, removeItem: refuse },
  });
  expect(webPlatform.storage.get("a")).toBeUndefined();
  expect(() => webPlatform.storage.set("a", "1")).not.toThrow();
  expect(() => webPlatform.storage.remove("a")).not.toThrow();
  // Reading `localStorage` itself throws where cookies are blocked.
  vi.stubGlobal(
    "window",
    Object.defineProperty({}, "localStorage", {
      get: () => {
        throw new Error("SecurityError");
      },
    }),
  );
  expect(webPlatform.storage.get("a")).toBeUndefined();
  expect(() => webPlatform.storage.set("a", "1")).not.toThrow();
});

it("reports no share sheet or notifications where the browser has none", async () => {
  vi.stubGlobal("navigator", {});
  await expect(webPlatform.share({ url: "https://example.com" })).resolves.toBe(false);
  vi.stubGlobal("Notification", undefined);
  await expect(webPlatform.notify!({ title: "x" })).resolves.toBe(false);
});

it("sets and clears the icon's number, and ignores a browser that has none or refuses", async () => {
  vi.stubGlobal("navigator", {});
  expect(() => webPlatform.setBadge!(2)).not.toThrow();
  const setAppBadge = vi.fn(() => Promise.reject(new Error("NotAllowedError")));
  const clearAppBadge = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { setAppBadge, clearAppBadge });
  webPlatform.setBadge!(2);
  expect(setAppBadge).toHaveBeenCalledExactlyOnceWith(2);
  webPlatform.setBadge!(0);
  expect(clearAppBadge).toHaveBeenCalledOnce();
  // A refusal left unhandled would fail this test run.
  await Promise.resolve();
});

it("clears with setAppBadge(0) where clearAppBadge is missing, and never throws", () => {
  const setAppBadge = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { setAppBadge });
  webPlatform.setBadge!(0);
  expect(setAppBadge).toHaveBeenCalledExactlyOnceWith(0);

  vi.stubGlobal("navigator", {
    setAppBadge: () => {
      throw new Error("NotAllowedError");
    },
    clearAppBadge: () => {
      throw new Error("NotAllowedError");
    },
  });
  expect(() => webPlatform.setBadge!(3)).not.toThrow();
  expect(() => webPlatform.setBadge!(0)).not.toThrow();

  vi.stubGlobal("navigator", { setAppBadge: () => undefined, clearAppBadge: () => undefined });
  expect(() => webPlatform.setBadge!(3)).not.toThrow();
  expect(() => webPlatform.setBadge!(0)).not.toThrow();
});
