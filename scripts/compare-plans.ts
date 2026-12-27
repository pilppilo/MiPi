/** Throwaway: MiPi's plan next to OpenCode's `todowrite` and rpiv-todo's `todo` (both MIT), on the same jobs. */
import { readFile } from "node:fs/promises";
import { withPlanReminder } from "../src/extensions/builtin/plans/reminder.ts";
import { converse, evalCommand } from "./model-evals.ts";
import { answerCall, openingMessages, parsePlansEval, plansPrompt, plansTools } from "./plans-evals.ts";

const source = JSON.parse(await readFile(new URL("compare-source.json", import.meta.url), "utf8"));
const load = async (id: string) =>
  parsePlansEval(JSON.parse(await readFile(new URL(`../evals/plans/${id}.json`, import.meta.url), "utf8")), id);
const jobs = await Promise.all(["four-releases", "handed-over", "three-asks"].map(load));
jobs.push({
  id: "one-by-one", row: 4, situation: "Each step needs the one before.", as: "main",
  message: "Find the next council meeting on https://vale.example.com/meetings. Then open its agenda and find the first item. Then open the report for that item and get its author. Then set a reminder for a day before the meeting that names the item and the author.",
  pages: {
    "https://vale.example.com/meetings": "Next meeting: Tuesday 12 January 2027 at 18:00. Agenda: https://vale.example.com/agenda/2027-01-12",
    "https://vale.example.com/agenda/2027-01-12": "Item 1: Repairs to Mill Bridge. Report: https://vale.example.com/reports/mill-bridge. Item 2: Any other business.",
    "https://vale.example.com/reports/mill-bridge": "Repairs to Mill Bridge. Author: Dana Whitlow, highways officer. Cost $40,000.",
  },
  expect: { plan: "first" },
} as never);

type Item = { id?: number; content: string; status: string };
const isOpen = ({ status }: Item) => status === "pending" || status === "in_progress";
const parse = (v: any) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } };
const PLAIN = "You are a helpful assistant that works for the user with the tools you have. Today is Tuesday, December 29, 2026.";
const todos = {
  type: "object", required: ["todos"],
  properties: { todos: { type: "array", description: "The updated todo list", items: { type: "object", required: ["content", "status"], properties: {
    content: { type: "string", description: "Brief description of the task" },
    status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"], description: "Current status of the task: pending, in_progress, completed, cancelled" } } } } },
};

function opencode(list: { items: Item[] }, args: any) {
  const sent = parse(args.todos);
  if (!Array.isArray(sent)) return { text: "Invalid input", isError: true };
  list.items = sent;
  if (sent.length === 0) return { text: "Todos cleared", isError: false };
  const count = (s: string) => sent.filter((t: Item) => t.status === s).length;
  const counts = [`${count("completed")}/${sent.length} completed`, ...["in_progress", "pending", "cancelled"].flatMap((s) => count(s) ? [`${count(s)} ${s.replace("_", " ")}`] : [])].join(", ");
  const active = sent.filter((t: Item) => t.status === "in_progress").map((t: Item) => JSON.stringify(t.content));
  return { text: `Todos updated: ${counts}${active.length ? `. In progress: ${active.join(", ")}` : ""}`, isError: false };
}

function rpiv(list: { items: Item[] }, args: any) {
  const ok = (text: string) => ({ text, isError: false });
  const at = list.items.findIndex(({ id }) => id === Number(args.id));
  switch (args.action) {
    case "create": {
      const tasks = parse(args.tasks) ?? [{ subject: args.subject }];
      if (!Array.isArray(tasks) || tasks.length === 0) return ok("Error: tasks[] must be non-empty");
      return ok(tasks.map(parse).map((task: any) => {
        const id = list.items.length + 1;
        list.items = [...list.items, { id, content: task.subject, status: "pending" }];
        return `Created #${id}: ${task.subject} (pending)`;
      }).join("\n"));
    }
    case "update": {
      if (at === -1) return ok(args.id === undefined ? "Error: id required for update" : `Error: #${args.id} not found`);
      const { status: from } = list.items[at]!;
      const to = args.status ?? from;
      if (from !== to && (from === "deleted" || (from === "completed" && to !== "deleted"))) return ok(`Error: illegal transition ${from} → ${to}`);
      if (from === to && args.activeForm === undefined) return ok(`No change: #${args.id} already matches the requested values (status: ${to})`);
      list.items = list.items.map((item, i) => (i === at ? { ...item, status: to } : item));
      return ok(`Updated #${args.id}${from === to ? "" : ` (${from} → ${to})`}`);
    }
    case "delete":
      if (at === -1) return ok(`Error: #${args.id} not found`);
      list.items = list.items.map((item, i) => (i === at ? { ...item, status: "deleted" } : item));
      return ok(`Deleted #${args.id}: ${list.items[at]!.content}`);
    case "clear": { const n = list.items.length; list.items = []; return ok(`Cleared ${n} tasks`); }
    default: {
      const seen = list.items.filter(({ status }) => status !== "deleted");
      return ok(seen.length === 0 ? "No tasks" : seen.map((t) => `[${t.status}] #${t.id} ${t.content}`).join("\n"));
    }
  }
}

const cases = ["mipi", "opencode", "rpiv"].flatMap((tool, at) => jobs.map((job, row) => ({ id: `${tool}_${job.id}`, row: at * 10 + row, tool, job })));
const states = new WeakMap<object, Item[][]>();

await evalCommand({
  name: "compare", cases, models: ["hy4-flash:off"], maxRounds: 24, promptCharacters: 60000,
  run: async ({ tool, job }, complete) => {
    const plan: any = { plan: { entries: [], nextId: 1 } };
    const list = { items: [] as Item[] };
    const seen: Item[][] = [];
    const mine = tool === "mipi";
    const all = plansTools(job.as);
    const web = all.filter(({ name }) => ["web_search", "web_fetch", "schedule"].includes(name));
    const run = await converse({
      systemPrompt: mine ? await plansPrompt(job.as)
        : tool === "rpiv" ? `${PLAIN}\n\nAvailable tools:\n- todo: Manage a task list to track multi-step progress\n\nGuidelines:\n${source.guidelines.map((g: string) => `- ${g}`).join("\n")}` : PLAIN,
      messages: mine ? openingMessages(job, plan.plan) : [{ role: "user", content: job.message, timestamp: Date.now() }],
      tools: (mine ? all : [...web, tool === "rpiv"
        ? { name: "todo", description: source.description, parameters: source.parameters }
        : { name: "todowrite", description: source.opencode, parameters: todos }]) as typeof all,
      maxRounds: 24,
      ...(mine ? { prepare: (messages: any) => [...(withPlanReminder(messages) ?? messages)] } : {}),
      answer: (name, args) => {
        const result = name === "todo" ? rpiv(list, args) : name === "todowrite" ? opencode(list, args) : answerCall(job, name, args, plan);
        seen.push(mine ? plan.plan.entries : list.items);
        return result;
      },
    }, complete as never);
    // What the owner sees: the list as it stands after each round.
    states.set(run, run.steps.flatMap((step, i) => (run.steps[i + 1]?.round === step.round ? [] : [seen[i]!])));
    return run;
  },
  grade: (_, run) => {
    const shown = states.get(run)!.map((items) => items.filter(({ status }) => status !== "deleted"));
    if (!shown.some((items) => items.length > 0)) return ["NOPLAN"];
    const issues = [];
    if (!shown.some((items) => items.some(isOpen) && items.some(({ status }) => status === "completed"))) issues.push("JUMPED");
    if (shown.at(-1)!.some(isOpen)) issues.push("LEFTOPEN");
    return issues;
  },
});
