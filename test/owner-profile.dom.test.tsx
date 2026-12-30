import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "../src/client/SettingsPanel.tsx";
import type { ModelsActions } from "../src/client/SettingsModelsSection.tsx";
import { PHONE_LAYOUT } from "../src/client/marks.tsx";
import { cleanup, mount, type } from "./helpers/dom.tsx";
import { modelOptionsFixture } from "./helpers/model-options.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const field = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!;
const saveButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent === "Save profile",
  )!;

describe.each([
  ["desktop", false],
  ["phone", true],
] as const)("the owner's profile on %s", (_layout, phone) => {
  it("shows once, and shows what was saved when that is what it already was", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === PHONE_LAYOUT ? phone : query.includes("reduced-motion"),
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
    const updateSettings = vi.fn(async () => ({ ok: true as const }));
    const ownerProfile = { ownerName: "Sam", timeZone: "Asia/Tokyo" };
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
