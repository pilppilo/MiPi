import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "../src/client/SettingsPanel.tsx";
import type { ModelsActions } from "../src/client/SettingsModelsSection.tsx";
import { PHONE_LAYOUT } from "../src/client/marks.tsx";
import type { OwnerProfile } from "../src/protocol.ts";
import { cleanup, click, mount, type } from "./helpers/dom.tsx";
import { modelOptionsFixture } from "./helpers/model-options.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const field = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!;
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent === name,
  )!;
const saveButton = () => button("Save profile");
const alert = () => document.querySelector('[role="alert"]')?.textContent ?? undefined;

const open = (ownerProfile: OwnerProfile, phone = false) => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === PHONE_LAYOUT ? phone : query.includes("reduced-motion"),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  const updateSettings = vi.fn(async () => ({ ok: true as const }));
  mount(
    <SettingsPanel
      conversations={[]}
      disabled={false}
      onOpen={vi.fn()}
      onRestore={vi.fn()}
      onClose={vi.fn()}
      models={{
        options: { ...modelOptionsFixture, ownerProfile },
        actions: { updateSettings } as unknown as ModelsActions,
      }}
    />,
  );
  return updateSettings;
};

describe.each([
  ["desktop", false],
  ["phone", true],
] as const)("the owner's profile on %s", (_layout, phone) => {
  it("shows once, and shows what was saved when that is what it already was", async () => {
    const ownerProfile = { ownerName: "Sam", timeZone: "Asia/Tokyo" };
    const updateSettings = open(ownerProfile, phone);
    expect(document.querySelectorAll("#owner-name")).toHaveLength(1);
    expect(saveButton().disabled).toBe(true);

    type(field("owner-name"), "  [Sam] ");
    type(field("owner-zone"), " asia/tokyo ");
    await act(async () => saveButton().click());
    expect(updateSettings).toHaveBeenCalledWith({ ownerProfile });
    expect(field("owner-name").value).toBe("Sam");
    expect(field("owner-zone").value).toBe("Asia/Tokyo");
    expect(saveButton().disabled).toBe(true);
  });
});

describe("the owner's profile", () => {
  it("saves a new name while the agent's zone is one this browser doesn't know", async () => {
    const updateSettings = open({ ownerName: "Sam", timeZone: "Mars/Olympus" });
    type(field("owner-name"), "Alex");
    await act(async () => saveButton().click());
    expect(updateSettings).toHaveBeenCalledWith({
      ownerProfile: { ownerName: "Alex", timeZone: "Mars/Olympus" },
    });
    // Another unknown zone is still refused here.
    type(field("owner-zone"), "Mars/Tharsis");
    await act(async () => saveButton().click());
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(alert()).toContain("Enter a time zone");
  });

  it("drops a refusal once a field changes", async () => {
    open({ ownerName: "Sam", timeZone: "Asia/Tokyo" });
    const refuse = async () => {
      type(field("owner-name"), "system");
      await act(async () => saveButton().click());
      expect(alert()).toContain("another sender");
    };
    await refuse();
    type(field("owner-name"), "Sam");
    expect(saveButton().disabled).toBe(true);
    expect(alert()).toBeUndefined();
    await refuse();
    type(field("owner-zone"), "Asia/Seoul");
    expect(alert()).toBeUndefined();
    await refuse();
    click(button("Use this device’s time zone"));
    expect(alert()).toBeUndefined();
  });
});
