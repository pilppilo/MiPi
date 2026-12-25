/**
 * The Spaces shell's small marks (COD-244): a bot's mark, the logo, and the shell's line icons. A bot's mark is a face
 * with moods (MIPI-225), or a Legacy mark, a shape with the bot's letters or an emoji (MIPI-39), whichever the owner
 * gave it.
 */
import type { SpaceId } from "./spaces.ts";
import {
  createContext,
  type CSSProperties,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type BotLook,
  type ConversationSummary,
  FACE_SHAPES,
  type FaceShape,
  isFaceShape,
} from "../protocol.ts";
import type { AvatarMood } from "./avatar-mood.ts";
import { BOT_COLORS, colorsOf, JADE } from "./bot-colors.ts";
import { FACE_VIEW_BOX, type FaceHandle, faceStage, sheetRow, stillFace } from "./face-motion.ts";
import type { BotActivity } from "./session/bots-list.ts";

/** Wide enough for the sidebar beside the chat: below it, the drawer slides in from the left. */
export const WIDE_LAYOUT = "(width >= 44rem)";

/** A phone, or a window as narrow as one: the native look of MIPI-168. */
export const PHONE_LAYOUT = "(width < 44rem)";

/** What a bot is doing, in words: it works, waits on something, or sleeps until it's needed. */
export const botStatusLabel = (activity: BotActivity | undefined): string =>
  activity === "running" ? "Working" : activity === "waiting" ? "Waiting" : "Asleep";

/** Each bot's look in the web door (MIPI-39), by conversation id: every `BotMark` below reads it. */
export const BotMarksContext = createContext<ReadonlyMap<number, BotLook>>(new Map());

/**
 * The look a bot has when the owner chose none. MiPi is the jade Dip. Any other bot's shape and color come from its
 * id, so they stay the same everywhere, and are never MiPi's.
 */
export const defaultLook = ({ id, kind }: Pick<ConversationSummary, "id" | "kind">): BotLook =>
  kind === "main"
    ? { shape: "dip", hue: JADE, text: { kind: "initial" } }
    : {
        shape: FACE_SHAPES[1 + (id % 7)]!,
        hue: BOT_COLORS[1 + ((id + Math.floor(id / 7)) % 7)]!.hue,
        text: { kind: "initial" },
      };

/** In a list or the header, large on a page of its own, or a choice in the look pickers, which shows no eyes. */
type MarkSize = "small" | "preview" | "swatch";

/** Decoration only: the name and state are always written beside it. */
export function BotMark({
  summary,
  activity,
  mood = "idle",
  size = "small",
  look,
}: {
  readonly summary: ConversationSummary;
  /** Makes a Legacy mark glow. A face shows its `mood` instead. */
  readonly activity: BotActivity | undefined;
  readonly mood?: AvatarMood;
  readonly size?: MarkSize;
  /** Draws this look instead of the bot's own: the pickers' preview of what isn't saved yet. */
  readonly look?: BotLook;
}) {
  const saved = useContext(BotMarksContext).get(summary.id);
  const shown = look ?? saved ?? defaultLook(summary);
  return isFaceShape(shown.shape) ? (
    // A face of its own for each bot: opening another chat must not carry over the last bot's glance or blink.
    <FaceMark key={summary.id} shape={shown.shape} hue={shown.hue} mood={mood} size={size} />
  ) : (
    <LegacyMark summary={summary} look={shown} activity={activity} size={size} />
  );
}

function FaceMark({
  shape,
  hue,
  mood,
  size,
}: {
  readonly shape: FaceShape;
  readonly hue: number;
  readonly mood: AvatarMood;
  readonly size: MarkSize;
}) {
  const { ink, layers } = colorsOf(hue);
  const root = useRef<HTMLSpanElement>(null);
  const body = useRef<HTMLSpanElement>(null);
  const left = useRef<SVGPathElement>(null);
  const right = useRef<SVGPathElement>(null);
  const face = useRef<FaceHandle | undefined>(undefined);
  // Drawn once by React; from then on the stage moves the same elements, so React must never write them again.
  const [first] = useState(() => stillFace(shape, mood));
  const hasEyes = size !== "swatch";
  useLayoutEffect(() => {
    if (!hasEyes) return;
    const handle = faceStage().add(
      { root: root.current!, body: body.current!, eyes: [left.current!, right.current!] },
      shape,
      mood,
    );
    face.current = handle;
    return () => {
      face.current = undefined;
      handle.remove();
    };
    // Its first shape and mood; the effect below brings every later one.
  }, [hasEyes]);
  useLayoutEffect(() => face.current?.show(shape, mood), [shape, mood]);
  return (
    <span
      ref={root}
      className={`bot-mark bot-mark--${size} bot-mark--face`}
      data-shape={shape}
      data-mood={hasEyes ? mood : undefined}
      aria-hidden="true"
    >
      <span ref={body} className="bot-face" style={{ transform: first.transform }}>
        {layers.map(({ column, turn, opacity }, index) => (
          <span
            key={index}
            className="bot-face-body"
            style={{
              backgroundPosition: `${((column / 7) * 100).toFixed(3)}% ${((sheetRow(shape) / 7) * 100).toFixed(3)}%`,
              ...(turn === 0 ? {} : { filter: `hue-rotate(${turn}deg)` }),
              ...(opacity === 1 ? {} : { opacity }),
            }}
          />
        ))}
        {!hasEyes ? null : (
          <svg className="bot-face-eyes" viewBox={FACE_VIEW_BOX} style={{ color: ink }}>
            <path ref={left} d={first.eyes[0]} />
            <path ref={right} d={first.eyes[1]} />
          </svg>
        )}
      </span>
    </span>
  );
}

/** The earlier marks (MIPI-39), in the faces' colors. No moods: it glows while the bot works. */
function LegacyMark({
  summary,
  look,
  activity,
  size,
}: {
  readonly summary: ConversationSummary;
  readonly look: BotLook;
  readonly activity: BotActivity | undefined;
  readonly size: MarkSize;
}) {
  const state = activity === "running" ? "awake" : activity === "waiting" ? "waiting" : "asleep";
  const { bubble, action, ink } = colorsOf(look.hue);
  const text = markContent(summary, look);
  const face = ["bot-mark-face", `bot-mark-face--${look.shape}`];
  if (text.kind === "letters" && graphemeCount(text.text) > 1) face.push("bot-mark-face--pair");
  if (text.kind === "emoji") face.push("bot-mark-face--emoji");
  return (
    <span
      className={`bot-mark bot-mark--${size} bot-mark--${state}`}
      style={
        {
          "--mark-action": action,
          "--mark-bubble": bubble,
          "--mark-ink": ink,
        } as CSSProperties
      }
      aria-hidden="true"
    >
      <span className={face.join(" ")}>
        {text.kind === "logo" ? <MiGlyph /> : text.kind === "none" ? null : text.text}
      </span>
    </span>
  );
}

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
function MiGlyph({ dot = "currentColor" }: { readonly dot?: string }) {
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

/** The logo beside the wordmark: MiPi's mark at rest, without a bot's state. */
export function MiPiLogo() {
  return (
    <span className="mipi-logo" aria-hidden="true">
      <MiGlyph dot={LOGO_DOT} />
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
