// What the setup page does, without the page: `show` draws one of the views below. The proof is in a cookie that no
// script can read, so a reload loses nothing.
import { readCode, takeSetupLink } from "./handoff.mjs";

const FIRST_WAIT_MS = 1_000;
const MAX_WAIT_MS = 15_000;
const WARNING =
  "Only paste a value you just copied from this page of your own MiPi. If someone sent you a value, don't use it: it would give them your MiPi.";

const UNREACHED = "Your MiPi didn't answer. Try again in a moment.";

export const views = {
  start: ({ error } = {}) => ({
    view: "start",
    title: "Set up sign-in",
    text: "Show that this MiPi is yours. Until you finish, nothing changes and nobody is signed out.",
    error,
    actions: ["Start"],
  }),
  waiting: ({ value, worker, setting }) => ({
    view: "waiting",
    title: "Show that this MiPi is yours",
    warning: WARNING,
    value,
    settings: `https://dash.cloudflare.com/?to=/:account/workers/services/view/${worker}/production/settings`,
    steps: [
      "Copy the verification value.",
      `Open the settings of the Worker "${worker}" in Cloudflare.`,
      `Under Variables and Secrets, add or edit the secret ${setting}.`,
      "Paste the value and choose Deploy. Then come back to this page.",
    ],
    actions: ["Copy verification value", "Open Cloudflare settings"],
    status: "Waiting for verification",
  }),
  code: ({ error } = {}) => ({
    view: "code",
    title: "Enter the code from your terminal",
    error,
    actions: ["Continue"],
  }),
  ready: () => ({
    view: "ready",
    title: "Create your passkey",
    text: "Every earlier passkey, password and session ends once it works. Your chats, bots and settings stay. The Vault stays locked until you enter its master password. Add a second way to sign in right after.",
    actions: ["Create passkey"],
  }),
  forgotten: () => ({
    view: "forgotten",
    title: "This browser didn't keep your proof",
    text: "Allow cookies for this address, or use a window that isn't private. The value you copied no longer works, so start again.",
    actions: ["Start again"],
  }),
  expired: () => ({ view: "expired", title: "That took over an hour", actions: ["Start again"] }),
  replaced: () => ({
    view: "replaced",
    title: "A newer verification value was saved",
    text: "If that wasn't you, someone else can change this Worker's settings.",
    actions: ["Start again"],
  }),
  done: () => ({ view: "done", title: "Your new sign-in works", actions: ["Sign in"] }),
};

/** `wait(ms)` and `now()` are the browser's timer and a clock that only counts on, so a wrong date does no harm. */
export function resetPage({ fetch, show, wait, now, location, history }) {
  let link;
  // Starting again leaves an earlier wait behind, which must not draw any more.
  let round = 0;
  const post = async (path, headers = {}) => {
    const response = await fetch(path, {
      method: "POST",
      headers,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    if (response.ok) return await response.json();
    return { state: response.status === 403 ? "wrong" : "refused" };
  };

  async function follow(first) {
    const mine = (round += 1);
    const ends = now() + first.left;
    let answer = first;
    show(views.waiting(first));
    for (let pause = FIRST_WAIT_MS; ; pause = Math.min(pause * 2, MAX_WAIT_MS)) {
      if (now() >= ends) answer = { state: "expired" };
      // Only a MiPi that has this route says so: the cookie is blocked, or was cleared.
      if (answer.state === "none") answer = { state: "forgotten" };
      if (["ready", "expired", "replaced", "done", "forgotten"].includes(answer.state)) {
        if (mine === round) show(views[answer.state]());
        return;
      }
      await wait(Math.min(pause, ends - now()));
      if (mine !== round) return;
      // While the change rolls out, an older version may answer, or nothing at all. Both mean: not yet.
      answer = await post("/reset/status").catch(() => ({ state: "refused" }));
    }
  }

  return {
    /** Runs before anything else on the page loads. */
    async load() {
      link = takeSetupLink({ location, history }, location.origin);
      if (link !== undefined) return show(views.code());
      const answer = await post("/reset/status").catch(() => ({ state: "refused" }));
      if (answer.state === "pending") return follow(answer);
      show(
        (["ready", "done", "replaced", "expired"].includes(answer.state)
          ? views[answer.state]
          : views.start)(),
      );
    },
    async start() {
      const answer = await post("/reset/ask").catch(() => ({ state: "refused" }));
      return answer.state === "pending" ? follow(answer) : show(views.start({ error: UNREACHED }));
    },
    async code(typed) {
      const { state } = await post("/reset/open", {
        "x-reset": `${link}.${readCode(typed)}`,
      }).catch(() => ({ state: "refused" }));
      if (state !== "ready")
        return show(
          views.code({
            error:
              state === "wrong"
                ? "That code doesn't work here. Check it, or run the command again."
                : UNREACHED,
          }),
        );
      link = undefined;
      show(views.ready());
    },
  };
}
