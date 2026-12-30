/** Splits `wrangler tail --format json`, which prints one indented object after another. */
function* objects(raw) {
  let depth = 0,
    start = 0,
    quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = depth > 0;
    else if (c === "{" && depth++ === 0) start = i;
    else if (c === "}" && depth > 0 && --depth === 0) yield raw.slice(start, i + 1);
  }
}

/** Only what the report needs: no headers, cookies or addresses. */
export function eventsFrom(raw) {
  const events = [];
  for (const text of objects(raw)) {
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      continue;
    }
    const url = event.event?.request?.url;
    if (typeof url !== "string") continue;
    const step = new URL(url).searchParams.get("step");
    if (step === null) continue;
    events.push({
      step,
      place:
        event.executionModel === "durableObject" || event.entrypoint === "CostProfile"
          ? "object"
          : "worker",
      outcome: event.outcome,
      cpu: event.cpuTime,
      wall: event.wallTime,
    });
  }
  return events;
}

const middle = (values, part) =>
  values.length === 0
    ? undefined
    : values.toSorted((a, b) => a - b)[
        Math.min(values.length - 1, Math.floor(values.length * part))
      ];
const ms = (value) => (value === undefined ? "?" : String(Math.round(value)));
const tally = (values) => {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([value, count]) => `${value}×${count}`).join(" ");
};

/** What the numbers mean for password sign-in. It says so when they don't settle it. */
export function verdict(events) {
  const at = (step, place) =>
    events.filter((event) => event.step === step && event.place === place);
  const over = (list) => list.filter(({ outcome }) => outcome === "exceededCpu").length;
  const bad = (list) => list.filter(({ outcome }) => outcome !== "ok").length;
  const control = [...at("worker scrypt", "worker"), ...at("worker scrypt-js", "worker")];
  const signIns = [...at("sign-in", "object"), ...at("wrong password", "object")];
  const burst = [...at("burst sign-in", "object"), ...at("work during burst", "object")];
  if (control.length === 0 || signIns.length === 0) return "UNCLEAR: too few log events arrived.";
  if (over(signIns) > 0)
    return `NO: ${over(signIns)} of ${signIns.length} password sign-ins hit the CPU limit in the object.`;
  if (bad(signIns) > 0)
    return `UNCLEAR: ${bad(signIns)} of ${signIns.length} sign-ins failed for another reason.`;
  if (over(control) === 0)
    return "UNCLEAR: the plain Worker never hit the 10 ms limit either, so this account may not be on the free plan.";
  if (bad(burst) > 0)
    return `ONE AT A TIME: single sign-ins fit, but ${bad(burst)} of ${burst.length} requests failed in the burst.`;
  return "YES: password sign-in fits in the object, while the same work in a plain Worker is cut off.";
}

export function report(samples, events, { tableOnly = false } = {}) {
  const rows = [["step", "answers", "time ms", "CPU ms", "most", "log says"]];
  for (const step of new Set(samples.map((sample) => sample.step))) {
    const mine = samples.filter((sample) => sample.step === step);
    const seen = (events ?? []).filter((event) => event.step === step);
    // Only "worker …" steps do their work in the Worker. For the rest its events say nothing about the object's cost,
    // so without an event from the object there is no number. The Worker's events stay in the saved file.
    const place = step.startsWith("worker ") ? "worker" : "object";
    const shown = seen.filter((event) => event.place === place);
    const cpu = shown.map((event) => event.cpu).filter((value) => typeof value === "number");
    rows.push([
      step,
      tally(mine.map(({ status }) => status)),
      ms(
        middle(
          mine.map(({ wall }) => wall),
          0.5,
        ),
      ),
      ms(middle(cpu, 0.5)),
      ms(cpu.length === 0 ? undefined : Math.max(...cpu)),
      tally(shown.map(({ outcome }) => outcome)) || "-",
    ]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  const table = rows
    .map((row) =>
      row
        .map((cell, i) => cell.padEnd(widths[i]))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
  if (tableOnly) return table;
  return `\n${table}\n\n${
    events === undefined
      ? "Local run: every step works. CPU and limits show only on a deployed Worker."
      : verdict(events)
  }`;
}
