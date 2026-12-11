import { describe, expect, it, vi } from "vitest";
import {
  applicationServerKey,
  deviceLabel,
  pushSupport,
  subscriptionForKey,
} from "../src/client/push-api.ts";

describe("the browser's Web Push API", () => {
  it("guides iOS users to the Home Screen and detects usable Web Push", () => {
    const safari = {
      userAgent: "Mozilla/5.0 (iPhone) Safari/604.1",
      serviceWorker: true,
      pushManager: false,
      notification: false,
      standalone: false,
    };
    expect(pushSupport(safari)).toBe("install-first");
    expect(pushSupport({ ...safari, standalone: true })).toBe("unsupported");
    expect(
      pushSupport({ ...safari, standalone: true, pushManager: true, notification: true }),
    ).toBe("supported");
    expect(pushSupport({ ...safari, userAgent: "Chrome/1" })).toBe("unsupported");
  });

  it("decodes an unpadded base64url key and labels devices", () => {
    expect(applicationServerKey("-_8")).toEqual(Uint8Array.of(251, 255));
    expect(deviceLabel("Mozilla/5.0 (iPhone) Version/18.0 Safari/604.1")).toBe("Safari on iPhone");
    expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Edg/130.0")).toBe(
      "Edge on Windows",
    );
    expect(deviceLabel("unknown")).toBe("Browser");
  });

  it.each([null, Uint8Array.of(251, 254).buffer])(
    "unsubscribes a missing or stale application server key before subscribing",
    async (applicationServerKey) => {
      const replacement = {} as PushSubscription;
      const unsubscribe = vi.fn(async () => true);
      const old = { options: { applicationServerKey }, unsubscribe } as unknown as PushSubscription;
      const manager = {
        getSubscription: async () => old,
        subscribe: vi.fn(async () => {
          expect(unsubscribe).toHaveBeenCalledOnce();
          return replacement;
        }),
      };
      expect(await subscriptionForKey(manager, "-_8")).toBe(replacement);
      expect(manager.subscribe).toHaveBeenCalledWith({
        userVisibleOnly: true,
        applicationServerKey: Uint8Array.of(251, 255),
      });
    },
  );

  it("keeps an existing subscription when the key bytes match", async () => {
    const existing = {
      options: { applicationServerKey: applicationServerKey("-_8").buffer },
      unsubscribe: vi.fn(),
    } as unknown as PushSubscription;
    const manager = { getSubscription: async () => existing, subscribe: vi.fn() };
    expect(await subscriptionForKey(manager, "-_8")).toBe(existing);
    expect(manager.subscribe).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });
});
