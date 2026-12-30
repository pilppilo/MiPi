import { origin } from "./auth.mjs";

// The installer opens this address privately. No ticket is sent on the initial GET.
export const setupLink = (ticket) => origin + "/setup#" + encodeURIComponent(ticket);

// Run before loading other content. The lab supplies a browser-shaped test double.
export async function acceptSetupLink(browser) {
  const url = new URL(browser.location.href);
  if (url.origin !== origin || url.pathname !== "/setup" || !url.hash)
    throw Error("Invalid setup link");
  browser.history.replaceState(null, "", "/setup");
  return browser.fetch("/handoff", {
    method: "POST",
    headers: { "x-ticket": decodeURIComponent(url.hash.slice(1)) },
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
}
