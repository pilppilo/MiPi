/** Modern's Bots tab: who works for you and what each is doing, then a page to run one of them. */
import { useEffect, useRef, useState } from "react";
import type { ApprovalSummary, ConversationSummary } from "../protocol.ts";
import { BotSheet, type BotSheetPage, PickRow } from "./BotSheet.tsx";
import {
  type BotExtras,
  changeExtras,
  clock,
  extras,
  type RuleKind,
  useExtras,
} from "./botSample.ts";
import { BotMark, CheckIcon, CloseIcon, MenuIcon, PlusIcon } from "./marks.tsx";
import { currentModel } from "./ModelPane.tsx";
import { conversationLabel, profileName } from "./names.ts";
import { calm, pan } from "./pan.ts";
import { Sheet, SheetBar } from "./Sheet.tsx";
import type { BotActivity } from "./session/bots-list.ts";
import {
  ActionRow,
  ChevronBackIcon,
  ChoiceRow,
  Group,
  ICONS,
  NavRow,
  SwitchRow,
} from "./settings-ui.tsx";
import { showHub, showPanel, useHub, useModern, usePanel, useWide } from "./style.ts";
import type { PiSession } from "./usePiSession.ts";

interface HubProps {
  readonly session: PiSession;
  readonly bots: readonly ConversationSummary[];
  readonly cobots: ReadonlyMap<number, readonly ConversationSummary[]>;
  readonly activity: ReadonlyMap<number, BotActivity>;
  readonly unread: ReadonlySet<number>;
  readonly showSystem: boolean;
  readonly onShowSystem: (show: boolean) => void;
  /** Shows a conversation, leaving the Bots tab. */
  readonly onOpen: (id: number) => void;
  readonly onMenu: () => void;
  readonly onNewBot: () => void;
}

/** One line on a bot, the most pressing thing first. */
function statusOf(
  bot: ConversationSummary,
  own: BotExtras,
  asks: ApprovalSummary | undefined,
  activity: BotActivity | undefined,
): { readonly text: string; readonly tone?: "ask" | "live" } {
  if (asks !== undefined) return { text: asks.summary, tone: "ask" };
  if (own.paused) return { text: "Paused" };
  if (activity === "running") return { text: "Working", tone: "live" };
  const next = own.reminders.find(({ on }) => on);
  if (next !== undefined)
    return {
      text: `${next.text}, ${next.repeat.replace(/^(Week|Every|Once)/, (word) => word.toLowerCase())} ${clock(next.time)}`,
    };
  return { text: bot.purpose ?? "Ready" };
}

export function BotsHub(props: HubProps) {
  const hub = useHub();
  const { session, bots, activity, unread, onMenu, onNewBot } = props;
  useExtras();
  const wide = useWide();
  if (!useModern() || wide || hub === false) return null;
  const open = bots.find(({ id }) => id === hub);
  const running = (id: number) =>
    activity.get(id) ??
    (session.activeConversation?.id === id && session.activeConversation.live?.active === true
      ? "running"
      : undefined);
  return (
    <div className="hub">
      <div className="hub-list" inert={open !== undefined}>
        <div className="hub-top">
          <button type="button" className="n-round n-glass" aria-label="Menu" onClick={onMenu}>
            <MenuIcon />
          </button>
          <button type="button" className="n-round n-glass" aria-label="New bot" onClick={onNewBot}>
            <PlusIcon />
          </button>
        </div>
        <div className="hub-scroll">
          <h1>Bots</h1>
          {bots.map((bot) => {
            const asks = session.approvals.find((one) => one.conversationId === bot.id);
            const status = statusOf(bot, extras(bot.id), asks, running(bot.id));
            return (
              <button
                key={bot.id}
                type="button"
                className="hub-bot"
                onClick={() => {
                  session.openConversation(bot.id);
                  showHub(bot.id);
                }}
              >
                <BotMark summary={bot} activity={running(bot.id)} />
                <span className="hub-bot-text">
                  <strong>{conversationLabel(bot)}</strong>
                  <small className={status.tone === undefined ? "" : `is-${status.tone}`}>
                    {status.text}
                  </small>
                </span>
                {asks !== undefined ? (
                  <em>Needs you</em>
                ) : unread.has(bot.id) ? (
                  <i className="bot-dot bot-dot--unread" />
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
      {open === undefined ? null : (
        <BotPage key={open.id} {...props} bot={open} activity={running(open.id)} />
      )}
    </div>
  );
}

/** The bots as a list beside the chat, for a PC's sidebar. */
export function BotRows({
  session,
  bots,
  cobots,
  activity,
  unread,
  current,
  onPick,
}: Pick<HubProps, "session" | "bots" | "cobots" | "activity" | "unread"> & {
  /** The open conversation: a bot, or one of its cobots. */
  readonly current: number | undefined;
  readonly onPick: (id: number) => void;
}) {
  useExtras();
  return (
    <ul className="bot-rows">
      {bots.map((bot) => {
        const asks = session.approvals.find((one) => one.conversationId === bot.id);
        const status = statusOf(bot, extras(bot.id), asks, activity.get(bot.id));
        return (
          <li key={bot.id}>
            <button
              type="button"
              className="bot-row"
              aria-current={bot.id === current ? "page" : undefined}
              onClick={() => onPick(bot.id)}
            >
              <BotMark summary={bot} activity={activity.get(bot.id)} />
              <span className="hub-bot-text">
                <strong>{conversationLabel(bot)}</strong>
                <small className={status.tone === undefined ? "" : `is-${status.tone}`}>
                  {status.text}
                </small>
              </span>
              {asks !== undefined || unread.has(bot.id) ? (
                <i
                  className="bot-dot bot-dot--unread"
                  role="img"
                  aria-label={asks === undefined ? "Unread" : "Needs you"}
                />
              ) : null}
            </button>
            {(cobots.get(bot.id) ?? []).map((cobot) => (
              <button
                key={cobot.id}
                type="button"
                className="bot-row bot-row--cobot"
                aria-current={cobot.id === current ? "page" : undefined}
                onClick={() => onPick(cobot.id)}
              >
                {conversationLabel(cobot)}
              </button>
            ))}
          </li>
        );
      })}
    </ul>
  );
}

/** A PC's right side: the open bot's controls, next to its chat. */
export function BotPanel({
  activeSummary,
  ...props
}: HubProps & { readonly activeSummary: ConversationSummary | undefined }) {
  const hub = useHub();
  const shown = usePanel();
  useExtras();
  const wide = useWide();
  const { bots, session } = props;
  const bot = bots.find(({ id }) => id === (activeSummary?.bot ?? activeSummary?.id));
  if (!useModern() || !wide || !shown || bot === undefined) return null;
  // MiPi's controls show from the Bots list; in Chat it is just the chat.
  if (bot.kind === "main" && hub === false) return null;
  const live =
    props.activity.get(bot.id) ??
    (session.activeConversation?.live?.active === true ? "running" : undefined);
  return <BotPage key={bot.id} {...props} bot={bot} activity={live} beside />;
}

function BotPage({
  session,
  bot,
  cobots,
  activity,
  showSystem,
  onShowSystem,
  onOpen,
  beside = false,
}: Omit<HubProps, "activity"> & {
  /** Next to the chat instead of over it: no Back and no way to the chat, which is right there. */
  readonly beside?: boolean;
  readonly bot: ConversationSummary;
  readonly activity: BotActivity | undefined;
}) {
  const page = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState<BotSheetPage | "home">();
  const [adding, setAdding] = useState<"reminder" | "rule">();
  const own = extras(bot.id);
  const change = (next: Partial<BotExtras>) => changeExtras(bot.id, next);
  const name = conversationLabel(bot);
  // Beside the chat, the chat's own card asks already.
  const asks = beside ? [] : session.approvals.filter((one) => one.conversationId === bot.id);
  const now = currentModel(session);
  const working = activity === "running";

  const leave = () => {
    const el = page.current;
    if (el === null || calm()) return showHub(true);
    el.style.transition = "";
    el.style.transform = "translateX(102%)";
    setTimeout(() => showHub(true), 260);
  };
  useEffect(() => {
    const el = page.current!;
    if (beside) return;
    return pan(el, {
      axis: "x",
      begin: (target) => !target.closest("input, textarea"),
      accept: (distance) => {
        el.style.transition = "none";
        return distance > 0;
      },
      move: (distance) => {
        el.style.transform = `translateX(${Math.max(0, distance)}px)`;
      },
      end: (distance, speed) => {
        el.style.transition = "";
        if (distance > el.offsetWidth * 0.35 || (speed > 0.4 && distance > 20)) leave();
        else el.style.transform = "";
      },
    });
  }, []);

  return (
    <div ref={page} className={beside ? "bot-page bot-page--beside" : "bot-page"}>
      <div className="hub-top">
        {beside ? null : (
          <button type="button" className="n-round n-glass" aria-label="Bots" onClick={leave}>
            <ChevronBackIcon />
          </button>
        )}
        {working ? (
          <button
            type="button"
            className="hub-pill n-glass"
            onClick={() => void session.stopRun(bot.id)}
          >
            Stop
          </button>
        ) : bot.kind === "main" ? null : (
          <button
            type="button"
            className="hub-pill n-glass"
            aria-pressed={own.paused}
            onClick={() => change({ paused: !own.paused })}
          >
            {own.paused ? "Resume" : "Pause"}
          </button>
        )}
        {beside ? (
          <button
            type="button"
            className="n-round"
            aria-label="Hide controls"
            onClick={() => showPanel(false)}
          >
            <CloseIcon />
          </button>
        ) : null}
      </div>
      <div className="hub-scroll">
        <div className="bot-hero">
          <BotMark summary={bot} activity={activity} size="preview" />
          <h1>{name}</h1>
          <p>{own.paused ? "Paused. It won't start anything by itself." : bot.purpose}</p>
        </div>

        {asks.map((ask) => (
          <div key={ask.id} className="bot-ask" role="group" aria-label="Needs you">
            <strong>{ask.summary}</strong>
            <p>{ask.reason}</p>
            <div>
              <button type="button" onClick={() => void session.decideApproval(ask.id, "deny")}>
                Deny
              </button>
              <button
                type="button"
                className="is-yes"
                onClick={() => void session.decideApproval(ask.id, "approve")}
              >
                Approve
              </button>
            </div>
          </div>
        ))}

        <Group caption="On its own">
          {own.reminders.map((one) => (
            <SwitchRow
              key={one.id}
              title={one.text}
              detail={`${one.repeat}, ${clock(one.time)}`}
              checked={one.on && !own.paused}
              disabled={own.paused}
              onChange={(on) =>
                change({
                  reminders: own.reminders.map((old) => (old.id === one.id ? { ...old, on } : old)),
                })
              }
            />
          ))}
          <ActionRow onClick={() => setAdding("reminder")}>Add a reminder</ActionRow>
        </Group>

        <Group caption="Can use">
          {Object.entries(own.access).map(([what, value]) =>
            value === "On" || value === "Off" ? (
              <SwitchRow
                key={what}
                title={what}
                {...(what === "Computers" ? { detail: "Still asks before it changes a file" } : {})}
                checked={value === "On"}
                onChange={(on) => change({ access: { ...own.access, [what]: on ? "On" : "Off" } })}
              />
            ) : (
              <ChoiceRow
                key={what}
                title={what}
                value={value}
                options={["Allow", "Ask first", "Block"].map((id) => ({ value: id, label: id }))}
                onChange={(next) => change({ access: { ...own.access, [what]: next } })}
              />
            ),
          )}
        </Group>

        <Group caption="Rules">
          {own.rules.map((rule) => (
            <ChoiceRow
              key={rule.id}
              title={rule.text}
              value={rule.kind}
              options={[
                { value: "Never", label: "Never" },
                { value: "Ask first", label: "Ask first" },
                { value: "No need to ask", label: "No need to ask" },
                { value: "Remove", label: "Remove rule" },
              ]}
              onChange={(kind) =>
                change({
                  rules:
                    kind === "Remove"
                      ? own.rules.filter(({ id }) => id !== rule.id)
                      : own.rules.map((old) =>
                          old.id === rule.id ? { ...old, kind: kind as RuleKind } : old,
                        ),
                })
              }
            />
          ))}
          <ActionRow onClick={() => setAdding("rule")}>Add a rule</ActionRow>
        </Group>

        {(cobots.get(bot.id) ?? []).length === 0 ? null : (
          <Group caption="Cobots">
            {cobots.get(bot.id)!.map((cobot) => (
              <NavRow
                key={cobot.id}
                title={conversationLabel(cobot)}
                detail={cobot.purpose}
                onClick={() => onOpen(cobot.id)}
              />
            ))}
          </Group>
        )}

        <Group caption="Setup">
          <NavRow
            title="Model"
            icon={ICONS.models}
            value={now?.name}
            onClick={() => setSheet("Model")}
          />
          {bot.kind === "bot" ? (
            <NavRow
              title="Toolkit"
              icon={ICONS.browser}
              value={profileName(bot.profile ?? "default", session.options)}
              onClick={() => setSheet("Toolkit")}
            />
          ) : null}
          <NavRow
            title="Personality"
            icon={ICONS.general}
            onClick={() => setSheet("Personality")}
          />
          <NavRow title="Appearance" icon={ICONS.theme} onClick={() => setSheet("Appearance")} />
          <NavRow title="All settings" icon={ICONS.archived} onClick={() => setSheet("home")} />
        </Group>
      </div>
      {beside ? null : (
        <button type="button" className="hub-search" onClick={() => onOpen(bot.id)}>
          <span>Message {name}</span>
        </button>
      )}

      {sheet === undefined ? null : (
        <BotSheet
          session={session}
          bot={bot}
          showSystem={showSystem}
          onShowSystem={onShowSystem}
          {...(sheet === "home" ? {} : { start: sheet })}
          onClose={() => setSheet(undefined)}
        />
      )}
      {adding === "reminder" ? (
        <AddReminder
          name={name}
          onAdd={(one) =>
            change({ reminders: [...own.reminders, { ...one, id: Date.now(), on: true }] })
          }
          onClose={() => setAdding(undefined)}
        />
      ) : adding === "rule" ? (
        <AddRule
          name={name}
          onAdd={(rule) => change({ rules: [...own.rules, { ...rule, id: Date.now() }] })}
          onClose={() => setAdding(undefined)}
        />
      ) : null}
    </div>
  );
}

const Done = ({ ready, onClick }: { readonly ready: boolean; readonly onClick: () => void }) => (
  <button
    type="button"
    className="n-round n-done"
    aria-label="Save"
    disabled={!ready}
    onClick={onClick}
  >
    <CheckIcon />
  </button>
);

function AddReminder({
  name,
  onAdd,
  onClose,
}: {
  readonly name: string;
  readonly onAdd: (one: {
    readonly text: string;
    readonly time: string;
    readonly repeat: string;
  }) => void;
  readonly onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [time, setTime] = useState("09:00");
  const [repeat, setRepeat] = useState("Weekdays");
  return (
    <Sheet label="New reminder" onClose={onClose}>
      {(close) => (
        <>
          <SheetBar
            title="New reminder"
            subtitle={name}
            onLeft={() => close()}
            action={
              <Done
                ready={text.trim() !== ""}
                onClick={() => {
                  onAdd({ text: text.trim(), time, repeat });
                  close();
                }}
              />
            }
          />
          <div className="n-scroll">
            <Group label="What to do">
              <textarea
                className="n-note"
                rows={2}
                value={text}
                aria-label="What to do"
                placeholder={`What should ${name} do?`}
                onChange={(event) => setText(event.currentTarget.value)}
              />
            </Group>
            <Group label="When">
              <label className="ui-row ui-row--plain ui-field">
                <span className="ui-key">Time</span>
                <input
                  type="time"
                  value={time}
                  onChange={(event) => setTime(event.currentTarget.value)}
                />
              </label>
              <ChoiceRow
                title="Repeat"
                value={repeat}
                options={["Every day", "Weekdays", "Mondays", "Fridays", "Once, tomorrow"].map(
                  (id) => ({ value: id, label: id }),
                )}
                onChange={setRepeat}
              />
            </Group>
          </div>
        </>
      )}
    </Sheet>
  );
}

const RULES: readonly { readonly kind: RuleKind; readonly detail: string }[] = [
  { kind: "Never", detail: "It's refused, whatever it says" },
  { kind: "Ask first", detail: "It waits for your yes" },
  { kind: "No need to ask", detail: "It goes ahead" },
];

function AddRule({
  name,
  onAdd,
  onClose,
}: {
  readonly name: string;
  readonly onAdd: (rule: { readonly text: string; readonly kind: RuleKind }) => void;
  readonly onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [kind, setKind] = useState<RuleKind>("Ask first");
  return (
    <Sheet label="New rule" onClose={onClose}>
      {(close) => (
        <>
          <SheetBar
            title="New rule"
            subtitle={name}
            onLeft={() => close()}
            action={
              <Done
                ready={text.trim() !== ""}
                onClick={() => {
                  onAdd({ text: text.trim(), kind });
                  close();
                }}
              />
            }
          />
          <div className="n-scroll">
            <Group label="Rule">
              {RULES.map((rule) => (
                <PickRow
                  key={rule.kind}
                  title={rule.kind}
                  detail={rule.detail}
                  on={rule.kind === kind}
                  onPick={() => setKind(rule.kind)}
                />
              ))}
            </Group>
            <Group label="About">
              <textarea
                className="n-note"
                rows={2}
                value={text}
                aria-label="What the rule is about"
                placeholder="Move a meeting, spend money, push to main"
                onChange={(event) => setText(event.currentTarget.value)}
              />
            </Group>
          </div>
        </>
      )}
    </Sheet>
  );
}
