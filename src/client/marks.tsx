/**
 * The Spaces shell's small marks (COD-244, D · Spaces): a bot's mark, a shape in its own colour that glows while the
 * bot works and fades while it sleeps (MiPi's own carries the logo, any other its initial, unless the owner gave it a
 * look of its own, MIPI-39), the logo, and the shell's line icons.
 */
import dipBody from "./logo-dip.webp";
import type { SpaceId } from "./spaces.ts";
import { createContext, type CSSProperties, useContext } from "react";
import type { BotLook, ConversationSummary } from "../protocol.ts";
import type { BotActivity } from "./session/bots-list.ts";

/** Wide enough for the sidebar beside the chat: below it, the drawer slides in from the left. */
export const WIDE_LAYOUT = "(width >= 44rem)";

/** A phone, or a window as narrow as one: the native look of MIPI-168. */
export const PHONE_LAYOUT = "(width < 44rem)";

/** MiPi's own hue, the indigo of the mock; any other bot's comes from its id, so it stays the same everywhere. */
export const MAIN_HUE = 246;

/** A bot's hue when it has no look of its own (MIPI-39). */
export const botHue = (summary: Pick<ConversationSummary, "id" | "kind">): number =>
  summary.kind === "main" ? MAIN_HUE : (summary.id * 97 + 20) % 360;

/** What a bot is doing, in words: it works, waits on something, or sleeps until it's needed. */
export const botStatusLabel = (activity: BotActivity | undefined): string =>
  activity === "running" ? "Working" : activity === "waiting" ? "Waiting" : "Asleep";

/** Each bot's look in the web door (MIPI-39), by conversation id: every `BotMark` below reads it. */
export const BotMarksContext = createContext<ReadonlyMap<number, BotLook>>(new Map());

/** The look a bot has when the owner chose none: its hue, its first letter ("Mi" for MiPi), a squircle. */
export const defaultLook = (summary: Pick<ConversationSummary, "id" | "kind">): BotLook => ({
  shape: "squircle",
  hue: botHue(summary),
  text: { kind: "initial" },
});

export function BotMark({
  summary,
  activity,
  size = "small",
  look,
}: {
  readonly summary: ConversationSummary;
  readonly activity: BotActivity | undefined;
  readonly size?: "small" | "preview";
  /** Draws this look instead of the bot's own: the Look editor's preview of what isn't saved yet. */
  readonly look?: BotLook;
}) {
  const saved = useContext(BotMarksContext).get(summary.id);
  const shown = look ?? saved ?? defaultLook(summary);
  const state = activity === "running" ? "awake" : activity === "waiting" ? "waiting" : "asleep";
  const ink = botInk(shown.hue);
  const text = markContent(summary, shown);
  const face = ["bot-mark-face", `bot-mark-face--${shown.shape}`];
  if (text.kind === "letters" && graphemeCount(text.text) > 1) face.push("bot-mark-face--pair");
  if (text.kind === "emoji") face.push("bot-mark-face--emoji");
  return (
    <span
      className={`bot-mark bot-mark--${size} bot-mark--${state}`}
      style={{ "--bot-hue": shown.hue, "--bot-ink": ink } as CSSProperties}
      aria-hidden="true"
    >
      <span className={face.join(" ")}>
        {text.kind === "logo" ? (
          <MiGlyph dot={shown.hue === MAIN_HUE ? LOGO_DOT : glyphDot(shown.hue, ink)} />
        ) : text.kind === "none" ? null : (
          text.text
        )}
      </span>
    </span>
  );
}

/** White reads on most marks; the light yellows and greens take a dark ink of their own hue instead. */
export const botInk = (hue: number): string =>
  hue >= 40 && hue <= 170 ? `hsl(${hue} 90% 18%)` : "#fff";

/** The logo's dot on a hue of the owner's: a light tint under white ink, a deeper shade under dark ink. */
const glyphDot = (hue: number, ink: string): string =>
  ink === "#fff" ? `hsl(${(hue + 22) % 360} 92% 86%)` : `hsl(${hue} 90% 30%)`;

const LOGO_DOT = "#d4ccff";

type MarkContent =
  | { readonly kind: "logo" }
  | { readonly kind: "letters"; readonly text: string }
  | { readonly kind: "emoji"; readonly text: string }
  | { readonly kind: "none" };

/** What a mark shows: MiPi's logo or a bot's first letter by default, the owner's letters or emoji, or nothing. */
function markContent(summary: ConversationSummary, look: BotLook): MarkContent {
  const text = look.text;
  switch (text.kind) {
    case "initial": {
      if (summary.kind === "main") return { kind: "logo" };
      const initial = botInitial(summary);
      return initial === null ? { kind: "none" } : { kind: "letters", text: initial };
    }
    case "letters":
    case "emoji":
      return text;
    case "none":
      return text;
    default: {
      const _: never = text;
      return { kind: "none" };
    }
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const graphemeCount = (text: string): number => [...graphemes.segment(text)].length;

/** Any other bot's mark carries the first character of its name (COD-274), or nothing while it has none. */
const botInitial = ({ name, title }: ConversationSummary): string | null => {
  const label = (name ?? title)?.trim();
  if (label === undefined || label.length === 0) return null;
  const first = graphemes.segment(label)[Symbol.iterator]().next().value?.segment;
  return first === undefined ? null : first.toLocaleUpperCase();
};

/**
 * MiPi's logo (COD-274): the "Mi" with its dot, drawn on MiPi's own mark. Same geometry as `public/icons/mipi.svg`,
 * whose squircle spans 32–480, so the view box below fills the mark edge to edge. The strokes take the mark's ink
 * (`currentColor`), so they read on a light hue too (MIPI-39).
 */
function MiGlyph({ dot = LOGO_DOT }: { readonly dot?: string }) {
  return (
    <svg className="mi-glyph" viewBox="32 32 448 448" aria-hidden="true" focusable="false">
      <g
        transform="translate(-4 4)"
        fill="none"
        stroke="currentColor"
        strokeWidth={44}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M144 336V184l72 88 72-88v152" />
        <path d="M368 264v72" />
      </g>
      <circle cx={364} cy={188} r={30} fill={dot} />
    </svg>
  );
}

/**
 * MiPi's own mark (MIPI-227): the jade Dip, whatever look the owner gave MiPi's bot. The body is the logo's own picture,
 * cut from the design's avatar sheet, with the eyes drawn over it so they stay sharp at any size.
 */
export function MiPiMark() {
  return (
    <svg
      className="mipi-mark"
      viewBox="-2.8 14.35 165.6 128.8"
      aria-hidden="true"
      focusable="false"
    >
      <image href={dipBody} x={-2.8} y={14.35} width={165.6} height={128.8} />
      <path
        fill="#062a20"
        stroke="#062a20"
        strokeWidth={2.5}
        strokeLinejoin="round"
        d="M37.74 69.5H60.26A13 13 0 1 1 37.74 69.5ZM99.74 69.5H122.26A13 13 0 1 1 99.74 69.5Z"
      />
    </svg>
  );
}

/** The logo (MIPI-227): the mark and "MiPi" as outlines (Onest 650), so no font loads. Whatever holds it names it. */
export function MiPiLogo() {
  return (
    <span className="mipi-logo" aria-hidden="true">
      <MiPiMark />
      <svg className="mipi-wordmark" viewBox="0 -746 1845 746" focusable="false">
        <path
          fill="currentColor"
          d="M0.0 0.0V-707.5H180.5L373.0 -358.0L563.5 -707.5H738.0V0.0H604.0V-533.0L398.0 -162.5H342.5L134.0 -533.0V0.0ZM842.5 0.0V-527.0H973.5V0.0ZM908.0 -584.0Q871.0 -584.0 848.5 -606.2Q826.0 -628.5 826.0 -664.0Q826.0 -700.0 849.5 -722.8Q873.0 -745.5 908.5 -745.5Q942.0 -745.5 966.2 -723.2Q990.5 -701.0 990.5 -664.5Q990.5 -628.5 967.2 -606.2Q944.0 -584.0 908.0 -584.0ZM1078.5 0.0V-707.5H1349.5Q1430.0 -707.5 1489.5 -683.0Q1549.0 -658.5 1581.8 -605.2Q1614.5 -552.0 1614.5 -464.5Q1614.5 -382.0 1578.2 -326.5Q1542.0 -271.0 1479.5 -243.5Q1417.0 -216.0 1337.0 -216.0H1212.5V0.0ZM1212.5 -336.0H1335.0Q1401.5 -336.0 1441.2 -367.8Q1481.0 -399.5 1481.0 -466.0Q1481.0 -524.5 1447.8 -554.2Q1414.5 -584.0 1343.5 -584.0H1212.5ZM1697.0 0.0V-527.0H1828.0V0.0ZM1762.5 -584.0Q1725.5 -584.0 1703.0 -606.2Q1680.5 -628.5 1680.5 -664.0Q1680.5 -700.0 1704.0 -722.8Q1727.5 -745.5 1763.0 -745.5Q1796.5 -745.5 1820.8 -723.2Q1845.0 -701.0 1845.0 -664.5Q1845.0 -628.5 1821.8 -606.2Q1798.5 -584.0 1762.5 -584.0Z"
        />
      </svg>
    </span>
  );
}

const icon = {
  width: 20,
  height: 20,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.7,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

export const MenuIcon = () => (
  <svg {...icon}>
    <path d="M4 7h16M4 12h16M4 17h16" />
  </svg>
);

export const SettingsIcon = () => (
  <svg {...icon}>
    <circle cx="12" cy="12" r="3" />
    <path d="M10.3 2.5h3.4l.5 2.2 1.5.6 1.9-1.2 2.3 2.3-1.2 1.9.6 1.5 2.2.5v3.4l-2.2.5-.6 1.5 1.2 1.9-2.3 2.3-1.9-1.2-1.5.6-.5 2.2h-3.4l-.5-2.2-1.5-.6-1.9 1.2-2.3-2.3 1.2-1.9-.6-1.5-2.2-.5v-3.4l2.2-.5.6-1.5-1.2-1.9 2.3-2.3 1.9 1.2 1.5-.6z" />
  </svg>
);

export const ChevronIcon = () => (
  <svg {...icon} width={16} height={16}>
    <path d="m9 5 7 7-7 7" />
  </svg>
);

export const SendIcon = () => (
  <svg {...icon}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </svg>
);

export const StopIcon = () => (
  <svg {...icon} fill="currentColor" stroke="none">
    <rect x="5" y="5" width="14" height="14" rx="2.5" />
  </svg>
);

export const PlusIcon = () => (
  <svg {...icon} width={16} height={16}>
    <path d="M12 5v14M5 12h14" />
  </svg>
);

export const SearchIcon = () => (
  <svg {...icon}>
    <circle cx="11" cy="11" r="6" />
    <path d="m20 20-4.5-4.5" />
  </svg>
);

export const SidebarIcon = () => (
  <svg {...icon}>
    <path d="M4 5h16v14H4zM9 5v14" />
  </svg>
);

export const PanelIcon = () => (
  <svg {...icon}>
    <path d="M4 5h16v14H4zM15 5v14" />
  </svg>
);

export const CopyIcon = () => (
  <svg {...icon} width={16} height={16}>
    <path d="M9 9h10v10H9zM5 15V5h10" />
  </svg>
);

/** Back along the line: a message quoted in the reply. */
export const QuoteIcon = () => (
  <svg {...icon} width={16} height={16}>
    <path d="M9 7L4 12l5 5M4 12h10a6 6 0 0 1 6 6" />
  </svg>
);

export const CheckIcon = () => (
  <svg {...icon} width={15} height={15}>
    <path d="M5 12l5 5 9-10" />
  </svg>
);

export const CloseIcon = () => (
  <svg {...icon}>
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

export const ChatIcon = () => (
  <svg {...icon}>
    <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V16h0a2.5 2.5 0 0 1-2-2.45z" />
  </svg>
);

export const WorkbenchIcon = () => (
  <svg {...icon}>
    <rect x="4" y="4" width="7" height="7" rx="2" />
    <rect x="13" y="4" width="7" height="7" rx="2" />
    <rect x="4" y="13" width="7" height="7" rx="2" />
    <path d="M13 16.5h7M16.5 13v7" />
  </svg>
);

/** A space's icon by id (`spaces.ts`). */
export function SpaceIcon({ id }: { readonly id: SpaceId }) {
  switch (id) {
    case "chat":
      return <ChatIcon />;
    case "workbench":
      return <WorkbenchIcon />;
    default: {
      const _: never = id;
      return null;
    }
  }
}
