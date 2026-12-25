/**
 * Whether a plug change is a risky one for the action check (MIPI-219, `ProposedAction.strict`), told from names in code
 * as `reads.ts` tells a read: the owner has to ask for it in the message being answered, and earlier messages only say
 * what that one means. Ordinary is only what is recognised as making or editing an everyday item. Everything else is
 * risky: deleting, paying, sending, publishing, merging, deploying, changing access, whatever takes code, SQL or a
 * command, and any name these rules don't know. A wrong guess costs a stricter question, never a card.
 */
import {
  ACTION_ARGUMENTS,
  argumentsOf,
  fieldsIn,
  type ReadPlug,
  type ReadTool,
  serviceWords,
  takesCode,
  wordsOf,
} from "./reads.ts";

/** Verbs that make, edit or tidy an item, and can be undone. */
const ORDINARY = new Set(
  (
    "add append archive assign close comment complete copy create draft duplicate edit label log mark move rename " +
    "reopen reorder respond save set star transition unarchive unassign unstar update write"
  ).split(" "),
);

/** The items such a verb may be about. A verb about anything else (a repository, a webhook, a price) is risky. */
const EVERYDAY = new Set(
  (
    "attachment block board card checklist comment comments column contact cycle data database description draft entry " +
    "epic event events field issue issues item items label labels list log message messages milestone module note " +
    "notes page pages playlist project queue reaction record records relation reminder repository row rows section " +
    "state status sub subtask summary tag tags task tasks ticket title todo todos view work workitem workitems " +
    "worklog link links jira"
  ).split(" "),
);

/** Words that make a call risky wherever they stand in its name. */
const RISKY = new Set(
  (
    "access admin all api billing cancel charge checkout collaborator credential delete deploy destroy dns drop erase " +
    "filter forward grant invite invoice key kick member members merge migrate migration order pay payment payout " +
    "permission permissions post price publish purchase purge push refund release remove reply revoke role rule " +
    "ruleset run secret send share shared subscribe subscription token transfer trigger unsubscribe user users vacation " +
    "visibility webhook wipe workflow"
  ).split(" "),
);

/** Arguments that turn an ordinary call into one others can see, or that changes who can. */
const EXPOSING = new Set(
  "visibility private public access role permission permissions share sharing invitees attendees guests".split(
    " ",
  ),
);

/** Whether a name says no more than an everyday change. */
function ordinaryName(name: string, skip: ReadonlySet<string>, about: string): boolean {
  const words = wordsOf(name).filter((word) => !skip.has(word));
  if (words.length === 0 || words.some((word) => RISKY.has(word))) return false;
  if (!words.some((word) => ORDINARY.has(word))) return false;
  const subject = [...words, ...wordsOf(about).filter((word) => !skip.has(word))];
  return (
    subject.some((word) => EVERYDAY.has(word)) &&
    // `create_repository` makes a place others may see; `star_repository` only marks one.
    !(words.includes("repository") && !words.includes("star") && !words.includes("unstar"))
  );
}

/** Whether this change has to be asked for in the owner's newest words. */
export function riskyChange(
  plug: ReadPlug,
  tool: ReadTool,
  args: Readonly<Record<string, unknown>>,
): boolean {
  const { names } = argumentsOf(tool);
  const given = [...fieldsIn(args)];
  if (takesCode([...names, ...given.map(([name]) => name)])) return true;
  if (given.some(([name]) => wordsOf(name).some((word) => EXPOSING.has(word)))) return true;
  const service = serviceWords(plug);
  // A tool with an `action` argument is told by it, and by its own name for what the action is about.
  const actions = given.filter(([name]) => (ACTION_ARGUMENTS as readonly string[]).includes(name));
  if (actions.length === 0) return !ordinaryName(tool.name, service, "");
  const toolIsRisky = wordsOf(tool.name).some((word) => RISKY.has(word) && !service.has(word));
  return (
    toolIsRisky ||
    !actions.every(
      ([, value]) => typeof value === "string" && ordinaryName(value, service, tool.name),
    )
  );
}
