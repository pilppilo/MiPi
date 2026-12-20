import { calm, pan } from "./pan.ts";

const phone = () => matchMedia("(width < 44rem)").matches;
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);

/** What sits outside React: the drawer's swipe, the keyboard's height and the held-message menu. */
export function startTouch(): void {
  drawerSwipe();
  settingsDrags();
  keyboard();
  heldMessages();
}

function drawerSwipe(): void {
  let open = false;
  let width = 1;
  const shell = () => $(".session-workspace")!;
  pan(document, {
    axis: "x",
    begin: (target, x) => {
      if (!phone() || !target.closest(".session-main, .session-sidebar")) return false;
      if (target.closest("textarea, input, pre, table, .n-slider, .bot-page")) return false;
      open = shell().classList.contains("session-workspace--drawer-open");
      // The first 16px are Safari's own back swipe.
      return open || x > 16;
    },
    accept: (distance) => {
      if (open === distance > 0 || getSelection()?.toString()) return false;
      width = $(".session-sidebar")!.offsetWidth;
      shell().classList.add("is-dragging");
      return true;
    },
    move: (distance) => {
      const at = Math.max(0, Math.min(1, (open ? 1 : 0) + distance / width));
      shell().style.setProperty("--drawer", String(at));
    },
    end: (distance, speed) => {
      shell().classList.remove("is-dragging");
      shell().style.removeProperty("--drawer");
      const toward = open ? -distance : distance;
      const flick = open ? -speed : speed;
      if (toward > 0 && (toward > width * 0.4 || flick > 0.35) && flick > -0.2)
        $(open ? ".drawer-scrim" : ".drawer-toggle")?.click();
    },
  });
}

/** The app's own Settings sheet: pull its bar down to close it, swipe right to go back a page. */
function settingsDrags(): void {
  const top = () =>
    [...document.querySelectorAll<HTMLElement>(".settings-page:not(.is-under, .is-leaving)")].at(
      -1,
    );
  pan(document, {
    axis: "y",
    begin: (target) => phone() && target.closest(".settings-panel .ui-page-head") !== null,
    accept: (distance) => distance > 0 && top()?.querySelector(".ui-page-close") != null,
    move: (distance) => {
      const panel = $(".settings-panel")!;
      panel.style.transition = "none";
      panel.style.translate = `0 ${Math.max(0, distance)}px`;
    },
    end: (distance, speed) => {
      const panel = $(".settings-panel")!;
      panel.style.transition = "";
      if (distance > 160 || speed > 0.5)
        top()?.querySelector<HTMLElement>(".ui-page-close")?.click();
      else panel.style.translate = "";
    },
  });
  pan(document, {
    axis: "x",
    begin: (target) =>
      phone() &&
      target.closest(".settings-panel") !== null &&
      !target.closest("input, textarea, table"),
    accept: (distance) => distance > 0,
    move: () => {},
    end: (distance, speed) => {
      if (distance > 70 || speed > 0.4) top()?.querySelector<HTMLElement>(".ui-back")?.click();
    },
  });
}

/** iOS slides the keyboard over the page, so the app takes the height that is left. */
function keyboard(): void {
  const view = window.visualViewport;
  if (!view) return;
  const root = document.documentElement;
  const fit = () => {
    if (view.scale !== 1) return;
    root.style.setProperty("--vh", `${view.height}px`);
    root.style.setProperty("--top", `${view.offsetTop}px`);
    root.classList.toggle("has-keyboard", window.innerHeight - view.height > 120);
  };
  view.addEventListener("resize", fit);
  view.addEventListener("scroll", fit);
  fit();
}

/** Hold a message: it lifts off the blurred chat with its menu attached. */
function heldMessages(): void {
  let timer = 0;
  let from: { x: number; y: number } | undefined;
  const cancel = () => {
    clearTimeout(timer);
    from = undefined;
  };
  document.addEventListener("pointerdown", (event) => {
    cancel();
    const target = event.target as Element;
    const message = target.closest<HTMLElement>(".transcript-message");
    if (!phone() || !message || event.button !== 0 || target.closest("button, a, summary, pre"))
      return;
    from = { x: event.clientX, y: event.clientY };
    timer = window.setTimeout(() => lift(message), 380);
  });
  document.addEventListener("pointermove", (event) => {
    if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > 8) cancel();
  });
  for (const end of ["pointerup", "pointercancel"]) document.addEventListener(end, cancel);
  document.addEventListener("contextmenu", (event) => {
    const message = (event.target as Element).closest<HTMLElement>(".transcript-message");
    if (!phone() || !message || (event.target as Element).closest("a")) return;
    event.preventDefault();
    cancel();
    lift(message);
  });
}

const ICON = {
  copy: "M9 9h10v10H9zM5 15V5h10",
  quote: "M9 7L4 12l5 5M4 12h10a6 6 0 0 1 6 6",
};

function lift(message: HTMLElement): void {
  if ($(".held")) return;
  getSelection()?.removeAllRanges();
  (document.activeElement as HTMLElement | null)?.blur();
  const text = (message.querySelector<HTMLElement>(".markdown") ?? message).innerText
    .replace(/^You\n/, "")
    .trim();
  const mine = message.classList.contains("transcript-message--user");
  const box = message.getBoundingClientRect();
  const held = document.createElement("dialog");
  held.className = "held";
  held.setAttribute("aria-label", "Message");
  const copy = message.cloneNode(true) as HTMLElement;
  copy.classList.add("held-message");
  copy.querySelector(".message-actions")?.remove();
  const menu = document.createElement("div");
  menu.className = "n-menu";
  const close = () => {
    held.classList.remove("is-open");
    setTimeout(() => (held.close(), held.remove()), calm() ? 0 : 200);
  };
  const action = (label: string, icon: string, run: () => void) => {
    const button = document.createElement("button");
    button.type = "button";
    button.innerHTML = `<span></span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icon}"/></svg>`;
    button.firstElementChild!.textContent = label;
    button.onclick = () => {
      run();
      close();
    };
    menu.append(button);
  };
  action("Copy", ICON.copy, () => {
    const field = document.createElement("textarea");
    field.value = text;
    held.append(field);
    field.select();
    document.execCommand("copy");
    field.remove();
  });
  action("Quote in reply", ICON.quote, () => {
    const field = $<HTMLTextAreaElement>("#prompt");
    if (!field) return;
    const quote = text.replace(/^/gm, "> ");
    const next = `${field.value ? `${field.value}\n` : ""}${quote}\n\n`;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, next);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    setTimeout(() => field.focus(), 210);
  });
  held.append(copy, menu);
  document.body.append(held);
  held.showModal();
  const room = held.clientHeight - menu.offsetHeight - 90;
  copy.style.maxHeight = `${room}px`;
  const height = Math.min(box.height, room);
  // Where it was, moved only as far as its menu needs to fit under it.
  const top = Math.max(60, Math.min(box.top, held.clientHeight - height - menu.offsetHeight - 40));
  copy.style.cssText += `top:${top}px;left:${box.left}px;width:${box.width}px;--from:${box.top - top}px`;
  const left = mine ? box.right - menu.offsetWidth : box.left;
  menu.style.cssText = `top:${top + height + 10}px;left:${Math.max(12, left)}px;transform-origin:${mine ? "100%" : "0"} 0`;
  void held.offsetHeight;
  held.classList.add("is-open");
  const born = performance.now();
  held.addEventListener("click", (event) => {
    // The finger that opened it lifts over it: that isn't a tap outside.
    if (!menu.contains(event.target as Node) && performance.now() - born > 450) close();
  });
  held.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
}
