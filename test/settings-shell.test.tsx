import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GeneralSection, SettingsPanel, settingsDepth } from "../src/client/SettingsPanel.tsx";

const base = {
  conversations: [],
  disabled: false,
  onOpen: () => {},
  onRestore: () => {},
  onClose: () => {},
};

afterEach(() => vi.unstubAllGlobals());

/** MIPI-130: Settings' shell, General and the theme switch. */
describe("Settings shell", () => {
  it("lists the sections in their order, General first, Archived last", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        ...base,
        vault: true,
        models: { options: undefined, actions: {} as never },
      }),
    );
    const names = [
      ...html.matchAll(/class="settings-section-link"[^>]*>.*?<span>(.*?)<\/span><\/button>/g),
    ].map(([, name]) => name);
    expect(names).toEqual(["General", "Models &amp; Providers", "Vault", "Archived"]);
  });

  it("opens on the phone's list: MiPi, the sections but General, and the theme", () => {
    const html = renderToStaticMarkup(createElement(SettingsPanel, { ...base, vault: true }));
    expect(html).toContain('aria-label="Close settings"');
    const sections = html.match(/aria-label="Sections">(.*?)<\/div>/)?.[1] ?? "";
    expect(sections).toContain(">Vault<");
    expect(sections).toContain(">Archived<");
    expect(sections).not.toContain(">General<");
    expect(html).toContain("System follows this phone&#x27;s light or dark setting.");
  });

  it("says on the phone's list what each section holds", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        ...base,
        conversations: [{ id: 2, kind: "bot", name: "Garden", archivedAt: 1 }],
        models: {
          options: {
            providers: [
              {
                id: "anthropic",
                name: "Anthropic",
                connection: { state: "error", reason: "401", checkedAt: 1 },
              },
            ],
          } as never,
          actions: {} as never,
        },
        usage: {
          usage: { spent: 0.42 } as never,
          loading: false,
          error: undefined,
          options: undefined,
          onRefresh: () => {},
          onLeave: () => {},
        },
      }),
    );
    expect(html).toContain('<span class="ui-value ui-value--danger">1 problem</span>');
    expect(html).toContain('<span class="ui-value">$0.42 today</span>');
    expect(html).toMatch(/>Archived<\/span><span class="ui-value">1</);
  });

  it("gives a section's page Back to Settings on a phone", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, { ...base, initialSection: "archived" }),
    );
    expect(html).toContain('<div class="settings-page is-under" inert="" aria-hidden="true">');
    expect(html).toContain('aria-label="Back to Settings"');
    expect(html).toContain('<h2 class="ui-page-title">Archived</h2>');
  });

  it("shows Notifications in General only when Web Push is advertised", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("navigator", { userAgent: "Browser" });
    const render = (push: boolean) =>
      renderToStaticMarkup(
        createElement(SettingsPanel, { ...base, initialSection: "general", push }),
      );
    expect(render(false)).not.toContain("Push notifications on this device");
    expect(render(true)).toContain("Push notifications on this device");
  });

  it("reads its own history entries and nothing else", () => {
    expect(settingsDepth({ mipiSettings: 2 })).toBe(2);
    expect(settingsDepth({ mipiSettings: "2" })).toBeUndefined();
    expect(settingsDepth(null)).toBeUndefined();
    expect(settingsDepth({ other: 1 })).toBeUndefined();
  });
});

describe("Settings → General", () => {
  it("shows MiPi, whether this screen is connected, and the theme as a segmented switch", () => {
    const html = renderToStaticMarkup(
      createElement(GeneralSection, { status: "connecting", phone: false }),
    );
    expect(html).toContain('<h2 class="ui-page-title">General</h2>');
    expect(html).toMatch(/Connecting · \d+\.\d+\.\d+/);
    expect(html).toContain('role="radiogroup" aria-label="Theme"');
    expect(html).toContain('role="radio" aria-checked="true">System');
    expect(html).toContain("Each device keeps its own theme.");
  });

  it("opens the in-app choice menu from a row on a phone", () => {
    const html = renderToStaticMarkup(
      createElement(GeneralSection, { status: "connected", phone: true }),
    );
    expect(html).not.toContain('role="radiogroup"');
    expect(html).toContain('class="choice-value">System</span>');
  });
});
