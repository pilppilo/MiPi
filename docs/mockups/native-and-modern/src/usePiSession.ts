/** Sample data in place of the live session: same shape, nothing leaves the page. */
import { useRef, useState } from "react";

const model = (
  provider: string,
  id: string,
  name: string,
  k: number,
  levels: string[],
  image = false,
) => ({
  provider,
  id,
  name,
  api: "openai-completions",
  contextWindow: k * 1000,
  maxTokens: 16_000,
  reasoning: levels.length > 1,
  supportedThinkingLevels: levels,
  input: image ? ["text", "image"] : ["text"],
  source: "builtin",
});
const compaction = {
  enabled: true,
  reserveTokens: 16_000,
  keepRecentTokens: 20_000,
  backgroundTokens: 8_000,
};
const options: any = {
  models: [
    model("opencode-go", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 1000, [
      "off",
      "low",
      "high",
      "xhigh",
    ]),
    model("opencode-go", "glm-5", "GLM 5", 200, ["off", "high"]),
    model(
      "opencode-go",
      "sample-vision",
      "Sample Vision",
      256,
      ["off", "minimal", "low", "medium", "high"],
      true,
    ),
    model("gateway", "big/model", "Big Model", 200, ["off", "medium"], true),
    model("gateway", "tiny", "Tiny Model", 32, ["off"]),
  ],
  providers: [
    { id: "opencode-go", name: "OpenCode Go", authSource: "env" },
    { id: "gateway", name: "Gateway", authSource: "vault" },
  ],
  profiles: [
    { id: "default", name: "Everyday tools" },
    { id: "empty", name: "Chat only" },
  ],
  tools: [],
  defaultModel: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
  defaultThinkingLevel: "low",
  compaction,
};
const initial: any[] = [
  { id: 4, kind: "main", name: "MiPi" },
  {
    id: 5,
    kind: "bot",
    name: "Planner",
    profile: "default",
    purpose:
      "Plan my week around meetings, protect time for focused work, and ask before moving anything on my calendar.",
  },
  {
    id: 8,
    kind: "cobot",
    bot: 5,
    name: "Lisbon trip",
    purpose: "Keep the Lisbon plan in one place.",
  },
  {
    id: 6,
    kind: "bot",
    name: "Research",
    profile: "default",
    purpose: "Compare sources and flag anything that still needs verification.",
  },
  {
    id: 7,
    kind: "bot",
    name: "Groceries",
    profile: "empty",
    purpose: "Keep a shared shopping list and group ingredients by aisle.",
  },
  { id: 9, kind: "chat", name: "Birthday ideas for Maya" },
  { id: 11, kind: "chat", name: "Rail pass or single tickets" },
  { id: 12, kind: "chat", name: "Why bread goes stale" },
  { id: 10, kind: "chat", name: "Desk setup" },
];
const capabilities = new Set([
  "activity",
  "models.configure",
  "diagnostics",
  "bot.marks",
  "bot.personality",
  "approvals",
  "chat.images",
  "run.control",
]);
const talk = (...texts: string[]) =>
  texts.map((text, i) => ({
    text,
    id: i + 1,
    role: i % 2 ? "assistant" : "user",
    timestamp: Date.now() - 60_000 * (12 - i),
  }));
const REPLY =
  "This is a sample reply, so nothing was sent. Try **Stop** while I'm writing, hold a message for its menu, or swipe right for your bots.";

export function usePiSession(): any {
  const [marks, setMarks] = useState(new Map());
  const [conversations, setConversations] = useState(initial);
  const [id, openConversation] = useState(4);
  const [drafts, setDrafts] = useState(new Map<number, string>());
  const [pictures, setPictureMap] = useState(new Map<number, any[]>());
  const [messages, setMessages] = useState<Record<number, any[]>>({
    4: talk(
      "Can we make the early train on Friday?",
      "Yes. Take the **8:20 to London** and you’ll have 40 minutes before the meeting.\n\n- **08:20** Leave Brighton\n- **10:05** Arrive at Victoria\n- **10:45** Meet Maya in Soho\n\nThe tickets are on hold until **noon today**.",
      "And the afternoon?",
      "I’d keep it free. You can walk to the gallery after lunch and take any train home after 4.",
      "Book the 8:20 then. Window seat if there is one.",
      "Done. Two seats in coach C, yours is by the window. I’ll remind you at 7:30 on Friday.",
    ),
    5: talk(
      "What does Thursday look like?",
      "Three meetings, all before noon. I kept **1 to 4** clear for the proposal.",
    ),
    8: talk(
      "Which neighbourhood should we stay in?",
      "Príncipe Real. It’s quiet at night and a short walk from everything on your list.",
    ),
  });
  const [agents, setAgents] = useState<Record<number, any>>({});
  const [live, setLive] = useState<any>(null);
  const [approvals, setApprovals] = useState<any[]>([
    {
      id: "1",
      conversationId: 5,
      tool: "move_event",
      summary: "Move Thursday’s 3:00 to Friday 10:00",
      reason: "It clashes with the train to London.",
      arguments: "{}",
    },
  ]);
  const timer = useRef<any>(undefined);
  const agent = agents[id] ?? { model: options.defaultModel, thinkingLevel: "low" };
  const append = (to: number, role: string, text: string) =>
    setMessages((all) => ({
      ...all,
      [to]: [
        ...(all[to] ?? []),
        { id: Date.now() + Math.random(), timestamp: Date.now(), role, text },
      ],
    }));
  const setDraft = (to: number, text: string) => setDrafts((all) => new Map(all).set(to, text));
  const finish = (to: number, text: string) => {
    clearInterval(timer.current);
    if (text) append(to, "assistant", text);
    setLive(null);
  };
  return {
    status: "connected",
    conversations,
    capabilities,
    marks,
    drafts,
    pictures,
    options,
    setDraft,
    openConversation,
    sending: [],
    approvals,
    async decideApproval(asked: string, decision: string) {
      const one = approvals.find((a) => a.id === asked);
      setApprovals((all) => all.filter((a) => a.id !== asked));
      if (one)
        append(
          one.conversationId,
          "assistant",
          decision === "approve"
            ? "Moved. Thursday afternoon is free now."
            : "Left it where it is.",
        );
      return { ok: true };
    },
    diag: undefined,
    setPictures: (to: number, next: any[]) => setPictureMap((all) => new Map(all).set(to, next)),
    setBotMark: (to: number, look: any) =>
      setMarks((all) => {
        const next = new Map(all);
        if (look) next.set(to, look);
        else next.delete(to);
        return next;
      }),
    activeConversationId: id,
    activeConversation: {
      id,
      entries: messages[id] ?? [],
      earlier: false,
      gaps: [],
      tools: [],
      compactions: [],
      queued: [],
      typing: [],
      agent,
      live: live?.to === id ? { active: true, text: live.text } : null,
    },
    setTyping() {},
    clearError() {},
    subscribeDiag() {},
    unsubscribeDiag() {},
    sendDraft(to: number) {
      const shots = pictures.get(to)?.length ?? 0;
      append(to, "user", ((drafts.get(to) ?? "") + " [Image]".repeat(shots)).trim());
      setDraft(to, "");
      setPictureMap(new Map());
      if (live) return true;
      setLive({ to, text: "" });
      const words = REPLY.split(" ");
      let n = -12;
      timer.current = setInterval(() => {
        n++;
        if (n > words.length) finish(to, REPLY);
        else if (n > 0) setLive({ to, text: words.slice(0, n).join(" ") });
      }, 70);
      return true;
    },
    async stopRun(to: number) {
      finish(to, live?.text ?? "");
    },
    async configureConversation(to: number, change: any) {
      setConversations((all) => all.map((c) => (c.id === to ? { ...c, ...change } : c)));
      const { compaction: own, ...rest } = change;
      setAgents((all) => {
        const next = {
          ...(all[to] ?? { model: options.defaultModel, thinkingLevel: "low" }),
          ...rest,
        };
        if (own === null) delete next.compaction;
        else if (own) next.compaction = own;
        return { ...all, [to]: next };
      });
      return { ok: true };
    },
    async createBot(bot: any) {
      const made = Date.now();
      setConversations((all) => [...all, { ...bot, id: made, kind: "bot" }]);
      openConversation(made);
      return true;
    },
    async createSideChat(name: string) {
      const made = Date.now();
      setConversations((all) => [...all, { name, id: made, kind: "chat" }]);
      openConversation(made);
      return true;
    },
    renameBot: (to: number, name: string) =>
      setConversations((all) => all.map((c) => (c.id === to ? { ...c, name } : c))),
    archiveBot(to: number) {
      setConversations((all) =>
        all.map((c) => (c.id === to ? { ...c, archivedAt: Date.now() } : c)),
      );
      openConversation(4);
    },
    restoreBot: (to: number) =>
      setConversations((all) =>
        all.map(({ archivedAt, ...c }) =>
          c.id === to ? c : { ...c, ...(archivedAt ? { archivedAt } : {}) },
        ),
      ),
  };
}
