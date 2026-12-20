/** What only the Modern design has: the tabs under the message box, the Bots page, and its two-tone icons. */
import { useState } from "react";
import { createPortal } from "react-dom";
import type { ConversationSummary } from "../protocol.ts";
import { NameForm } from "./NameForm.tsx";
import type { SpaceId } from "./spaces.ts";
import { showHub, useHub, useModern, useWide } from "./style.ts";
import type { PiSession } from "./usePiSession.ts";

const line = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

/** Outlined while another tab is open, filled on its own. */
const TAB_ICONS = {
  chat: "M12 4.2c-4.7 0-8.5 3.2-8.5 7.3 0 2.2 1.100 4.100 2.900 5.500l-.6 3.200 3.500-1.700c.9.2 1.800.3 2.700.3 4.700 0 8.500-3.200 8.500-7.300S16.700 4.200 12 4.200z",
  bots: "M8 4.500h8a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4v-7a4 4 0 0 1 4-4z",
  workbench: "M4 12h3.500l2.500-6.500 4 13 2.500-6.500H20",
} as const;

export function TabIcon({
  id,
  on = false,
}: {
  readonly id: keyof typeof TAB_ICONS;
  readonly on?: boolean;
}) {
  return (
    <svg
      {...line}
      fill={on && id !== "workbench" ? "currentColor" : "none"}
      strokeWidth={on && id === "workbench" ? 2.8 : 1.8}
    >
      <path d={TAB_ICONS[id]} />
      {id === "bots" ? (
        <path d="M9.300 10.500v2M14.700 10.500v2" className={on ? "icon-cut" : ""} />
      ) : null}
    </svg>
  );
}

export const NewIcon = () => (
  <svg {...line}>
    <path d="M12 5H8a4 4 0 0 0-4 4v7a4 4 0 0 0 4 4h7a4 4 0 0 0 4-4v-4M18.500 3.600a1.800 1.800 0 0 1 2 2.600L13 13.700l-3.200.7.7-3.200z" />
  </svg>
);

export const TuneIcon = () => (
  <svg {...line}>
    <path d="M4 8h9M19 8h1M4 16h1M11 16h9" />
    <circle cx="16" cy="8" r="2.600" />
    <circle cx="8" cy="16" r="2.600" />
  </svg>
);

/** A bot's own conversation, or one it made: it belongs to the Bots tab. MiPi and side chats belong to Chat. */
export const isBotChat = (summary: ConversationSummary | undefined): boolean =>
  summary?.kind === "bot" || summary?.kind === "cobot";

export function TabBar({
  space,
  hasWorkbench,
  summary,
  asking,
  onPick,
  onHome,
}: {
  readonly space: SpaceId;
  readonly hasWorkbench: boolean;
  readonly summary: ConversationSummary | undefined;
  /** How many bots wait for a yes. */
  readonly asking: number;
  readonly onPick: (space: SpaceId) => void;
  /** Opens MiPi. */
  readonly onHome: () => void;
}) {
  const hub = useHub();
  const wide = useWide();
  if (!useModern() || wide) return null;
  const talking = hub === false && space === "chat";
  const inBots = hub !== false || (talking && isBotChat(summary));
  const tab = (id: keyof typeof TAB_ICONS, label: string, on: boolean, go: () => void) => (
    <button type="button" aria-label={label} aria-current={on ? "page" : undefined} onClick={go}>
      <TabIcon id={id} on={on} />
      {id === "bots" && asking > 0 ? <b>{asking}</b> : null}
    </button>
  );
  return (
    <nav className="tab-bar" aria-label="Tabs">
      {tab("chat", "Chat", talking && !inBots, () => {
        const bot = isBotChat(summary) || summary?.kind === "main";
        showHub(false);
        if (space !== "chat") onPick("chat");
        // From a bot, or a second tap: home to MiPi. Otherwise back to the side chat that was open.
        if (bot || talking) onHome();
      })}
      {tab("bots", asking > 0 ? `Bots, ${asking} waiting for you` : "Bots", inBots, () =>
        showHub(true),
      )}
      {hasWorkbench
        ? tab("workbench", "Workbench", hub === false && space === "workbench", () => {
            showHub(false);
            if (space !== "workbench") onPick("workbench");
          })
        : null}
    </nav>
  );
}

export function NewSideChat({
  session,
  onCreated,
  onClose,
}: {
  readonly session: PiSession;
  readonly onCreated: () => void;
  readonly onClose: () => void;
}) {
  return createPortal(
    <div className="n-alert-layer">
      <div className="n-alert" role="dialog" aria-modal="true" aria-label="New side chat">
        <h2>New side chat</h2>
        <NameForm
          label="New side chat"
          disabled={session.status !== "connected"}
          onSave={async (name) => {
            if (await session.createSideChat(name)) {
              onClose();
              onCreated();
            }
          }}
          onCancel={onClose}
        />
      </div>
    </div>,
    document.body,
  );
}

/** Modern's buttons at the top right, joined in one capsule: a new side chat, and this bot's settings. */
export function ChatActions({
  session,
  onSettings,
}: {
  readonly session: PiSession;
  readonly onSettings: () => void;
}) {
  const [naming, setNaming] = useState(false);
  return (
    <div className="n-joined n-glass">
      <button type="button" aria-label="New side chat" onClick={() => setNaming(true)}>
        <NewIcon />
      </button>
      <button type="button" aria-label="Bot settings" onClick={onSettings}>
        <TuneIcon />
      </button>
      {naming ? (
        <NewSideChat session={session} onCreated={() => {}} onClose={() => setNaming(false)} />
      ) : null}
    </div>
  );
}

export function greeting(now = new Date()): string {
  const hour = now.getHours();
  if (hour < 5 || hour >= 18) return "Good evening";
  return hour < 12 ? "Good morning" : "Good afternoon";
}
