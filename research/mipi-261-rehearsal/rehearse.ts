import { writeFileSync } from "node:fs";
import { CASES, type BenchCase } from "./cases.ts";
import { PlugServer, READ_TOOL, type PlugServerOptions } from "./plug-server.ts";
import { openSession } from "./session-swap.ts";
const [main, pr, out] = process.argv.slice(2) as [string, string, string];
const s = await openSession(main, CASES["garden-plain"] as BenchCase, { kind: "none" });
const heard = s.listen();
type Plug = { name: string; id: string; server: PlugServer };
const plugs: Plug[] = [];
const rows: { phase: string; step: string; ok: boolean; note: string }[] = [];
const say = (phase: string, step: string, ok: boolean, note = "") => { rows.push({ phase, step, ok, note }); console.log(ok ? "ok  " : "FAIL", phase, "|", step, "|", note); };
const KEY = "rehearsal-key-0123456789abcdef";
const add = async (name: string, o: Omit<PlugServerOptions, "host">): Promise<Plug> => {
  const server = new PlugServer({ ...o, host: `${name}.bench.example` });
  const p = { name, id: await s.addPlug(name, server), server }; plugs.push(p); return p;
};
const signIn = async (phase: string, p: Plug) => {
  const st = await s.owner("POST", `/api/plugs/${p.id}/oauth/start`, {});
  const body = (await st.json()) as { authorizeUrl?: string; error?: string };
  if (!st.ok) return say(phase, `sign in: ${p.name}`, false, body.error);
  const link = new URL(body.authorizeUrl!); const back = new URL(link.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", "bench-code"); back.searchParams.set("state", link.searchParams.get("state")!);
  const loc = (await s.owner("GET", back.pathname + back.search)).headers.get("Location") ?? "";
  const again = (await s.owner("GET", back.pathname + back.search)).headers.get("Location") ?? "";
  say(phase, `sign in: ${p.name}`, loc.includes("oauth=ok") && again.includes("reason=expired"), `${loc}; replay ${again}`);
};
const call = async (phase: string, p: Plug, what = "call", want = true) => {
  const from = p.server.seen.length, w = p.server.worked.length;
  const { stored } = await s.probe([[{ name: "plug_call", arguments: { plug: p.name, tool: READ_TOOL, arguments: { plant: "beans" } } }]]);
  const ok = stored.toolErrors.length === 0 && p.server.worked.length === w + 1;
  say(phase, `${what}: ${p.name}`, ok === want, `${p.server.wire(from).join(", ")}${ok ? "" : ` -> ${stored.toolTexts[0]}`}`);
};
const refresh = async (phase: string, p: Plug, want = true) => {
  const r = await s.listPlug(p.id); const t = await r.text(); say(phase, `refresh tools: ${p.name}`, r.ok === want, r.ok ? "" : t);
};
const status = async (phase: string) => {
  const l = (await (await s.owner("GET", "/api/plugs")).json()) as { plugs: { name: string; oauth?: { status: string }; toolCount: number }[] };
  const bad = l.plugs.filter((p) => (p.oauth && p.oauth.status !== "connected") || p.toolCount === 0);
  say(phase, "Settings lists every plug connected with its tools", bad.length === 0, l.plugs.map((p) => `${p.name}:${p.oauth?.status ?? "-"}:${p.toolCount}`).join(" "));
};
const renew = async (phase: string, p: Plug) => { p.server.revoke(); await call(phase, p, "renew, then call"); };
try {
  const A = "1 main";
  const oauth = await add("oauth-old", { auth: { kind: "oauth" } });
  const key = await add("key-old", { auth: { kind: "key", key: KEY } });
  const pub = await add("public-old", {}); const both = await add("both-old", { speaks: "both" });
  await signIn(A, oauth); for (const p of [key, pub, both]) await refresh(A, p); for (const p of plugs) await call(A, p); await status(A);
  await s.swap(pr); const B = "2 #296";
  await status(B); for (const p of [...plugs]) await call(B, p, "call, no new sign-in"); await renew(B, oauth);
  for (const p of [...plugs]) await refresh(B, p);
  const oauth2 = await add("oauth-new", { auth: { kind: "oauth" } }); const key2 = await add("key-new", { auth: { kind: "key", key: KEY } });
  const only = await add("newest-only", { speaks: "2026" });
  await signIn(B, oauth2); await signIn(B, oauth); await refresh(B, key2); await refresh(B, only); for (const p of plugs) await call(B, p, "call after"); await status(B);
  await s.swap(main); const C = "3 rolled back to main";
  await status(C); for (const p of [...plugs]) await call(C, p, "call, no new sign-in", p !== only); await renew(C, oauth); await renew(C, oauth2);
  for (const p of [...plugs]) await refresh(C, p, p !== only); await signIn(C, oauth2);
  await s.swap(pr); const D = "4 #296 again"; await status(D); for (const p of [...plugs]) await call(D, p, "call, no new sign-in");
} catch (e) { say("-", "rehearsal", false, String((e as Error).stack)); }
const secrets = [KEY, ...plugs.flatMap((p) => p.server.tokens)]; const texts = [...heard.model, ...heard.browser];
say("all", "no key or token reached the model or the browser", texts.length > 0 && !secrets.some((x) => texts.some((t) => t.includes(x))), `${secrets.length} secrets, ${texts.length} messages`);
say("all", "no server objected to a request", plugs.every((p) => p.server.seen.every((r) => r.problem === null)), [...new Set(plugs.flatMap((p) => p.server.seen.flatMap((r) => r.problem ?? [])))].join("; "));
writeFileSync(out, JSON.stringify(rows, null, 1) + "\n"); console.log(rows.filter((r) => !r.ok).length, "failed of", rows.length); process.exit(0);
