import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SettingsPanel } from "../src/client/SettingsPanel.tsx";
import { initialDiagState } from "../src/client/session/diag-buffer.ts";

// Mounting Diagnostics subscribes to the live tail (`diagnostics-lifecycle.test.tsx`): here, only when it mounts.
vi.mock("../src/client/DiagnosticsSection.tsx", () => ({
  DiagnosticsSection: () => createElement("div", { "data-diagnostics-mounted": "" }),
}));

it("mounts Diagnostics only while it is the section shown", () => {
  const props = {
    conversations: [],
    disabled: false,
    onOpen: () => {},
    onRestore: () => {},
    onClose: () => {},
    diagnostics: {
      diag: initialDiagState,
      onSubscribe: () => {},
      onUnsubscribe: () => {},
      onAskMiPi: () => {},
    },
  };
  const mounted = (initialSection?: "diagnostics" | "archived") =>
    renderToStaticMarkup(
      createElement(SettingsPanel, {
        ...props,
        ...(initialSection === undefined ? {} : { initialSection }),
      }),
    ).includes("data-diagnostics-mounted");
  expect(mounted("diagnostics")).toBe(true);
  expect(mounted("archived")).toBe(false);
  // The phone's Settings list shows no section until one is picked.
  expect(mounted()).toBe(false);
});
