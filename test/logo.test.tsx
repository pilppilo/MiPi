import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BotMarksContext, MiPiMark } from "../src/client/marks.tsx";
import { THEME_COLORS } from "../src/client/session/theme.ts";
import { GeneralSection } from "../src/client/SettingsPanel.tsx";

/** MIPI-227: the logo, and the icons an installed app, a tab and a notification show. */
const sources = import.meta.glob<string>(
  ["../index.html", "../public/manifest.webmanifest", "../public/sw.js"],
  { query: "?raw", import: "default", eager: true },
);
const page = sources["../index.html"]!;
const manifest = sources["../public/manifest.webmanifest"]!;
const worker = sources["../public/sw.js"]!;
const files = Object.keys(import.meta.glob("../public/icons/*", { query: "?url" })).map((path) =>
  path.replace("../public", ""),
);
const named = (text: string) => [...text.matchAll(/\/icons\/[\w.-]+/g)].map(([path]) => path);

it("shows the jade Dip beside the name in Settings, whatever look MiPi's bot has", () => {
  const mark = renderToStaticMarkup(<MiPiMark />);
  const looks = new Map([[1, { shape: "circle", hue: 20, text: { kind: "none" } } as const]]);
  const settings = renderToStaticMarkup(
    <BotMarksContext value={looks}>
      <GeneralSection status="connected" phone={false} />
    </BotMarksContext>,
  );
  expect(settings).toContain(mark);
  expect(settings).toMatch(/settings-app-name">MiPi</);
});

it("names only icons that exist, and ships none that nothing names", () => {
  const used = [...named(page), ...named(manifest), ...named(worker)];
  expect([...new Set(used)].sort()).toEqual(files.sort());
});

it("gives Android its silhouette badge, and the manifest plain and maskable icons", () => {
  expect(worker).toContain('icon: "/icons/mipi-dip-192.png"');
  expect(worker).toContain('badge: "/icons/mipi-dip-badge-96.png"');
  const { icons } = JSON.parse(manifest) as { icons: { src: string; purpose: string }[] };
  expect(icons.map(({ src, purpose }) => [src, purpose])).toEqual([
    ["/icons/mipi-dip-192.png", "any"],
    ["/icons/mipi-dip-512.png", "any"],
    ["/icons/mipi-dip-maskable-192.png", "maskable"],
    ["/icons/mipi-dip-maskable-512.png", "maskable"],
  ]);
});

it("gives an installed app the phone's dark color, which Android shows behind the keyboard (MIPI-230)", () => {
  const colors = JSON.parse(manifest) as { background_color: string; theme_color: string };
  expect(colors.background_color).toBe(THEME_COLORS.phone.dark);
  expect(colors.theme_color).toBe(THEME_COLORS.phone.dark);
});
