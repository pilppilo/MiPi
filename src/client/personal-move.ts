import type { PersonalPayload } from "../lib/vault-crypto.ts";
import {
  MAX_HINT,
  MAX_NAME,
  sameLoginSite,
  usernameRefusal,
  valueRefusal,
  type BotSecretInfo,
  type NewBotSecret,
  type PersonalCategory,
} from "../protocol.ts";
import { NEW_ITEM_ACCESS, siteHost } from "./vault-forms.ts";
import { defaultLoginPage, LOGIN_DEFAULTS, SECRET_AUTH_TYPES } from "./vault-presets.ts";

export interface ReadablePersonalItem {
  readonly id: string;
  readonly category: PersonalCategory;
  readonly data: PersonalPayload;
}

export type PersonalMove =
  | { readonly kind: "download"; readonly item: ReadablePersonalItem; readonly reason: string }
  | {
      readonly kind: "move";
      readonly item: ReadablePersonalItem;
      readonly login: NewBotSecret;
      readonly needsDownload: boolean;
    };

const PUBLIC_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const LOCAL_HOST = /(?:^|\.)(?:localhost|local|internal|home\.arpa|lan|intranet)$/;
const IP_ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function publicSite(website: string): { host: string; port?: number } | undefined {
  const text = website.trim();
  if (text === "") return undefined;
  // Parse as HTTPS so an explicit port is only dropped when it is the HTTPS default.
  const url = URL.parse(
    text.includes("://") ? text.replace(/^http:/i, "https:") : "https://" + text,
  );
  if (url === null || url.protocol !== "https:" || url.username !== "" || url.password !== "")
    return undefined;
  const host = siteHost(text).replace(/\.+$/, "");
  return PUBLIC_HOST.test(host) && !LOCAL_HOST.test(host) && !IP_ADDRESS.test(host)
    ? { host, ...(url.port === "" ? {} : { port: Number(url.port) }) }
    : undefined;
}

export function planPersonalMoves(
  items: readonly ReadablePersonalItem[],
  existing: readonly BotSecretInfo[],
  bots: readonly number[],
): PersonalMove[] {
  const names = existing
    .filter(({ policy }) => policy.login !== undefined)
    .map(({ name, policy }) => ({ name, host: policy.hosts[0] ?? "" }));
  return items.map((item) => {
    const download = (reason: string): PersonalMove => ({ kind: "download", item, reason });
    if (item.category !== "login") return download("Download this personal item.");
    const site = publicSite(item.data.fields.website ?? "");
    if (site === undefined) return download("The website needs a public host name.");
    const { host, port } = site;
    const username = item.data.fields.username ?? "";
    const usernameError = usernameRefusal(username);
    if (usernameError !== undefined) return download(usernameError);
    const password = item.data.fields.password ?? "";
    const valueError = valueRefusal(password, { login: true });
    if (valueError !== undefined) return download(valueError);
    if (bots.length === 0) return download("MiPi's main bot is unavailable.");

    const base = item.data.name.trim() || host;
    let name = base.slice(0, MAX_NAME).trimEnd();
    let number = 2;
    while (
      names.some(
        (entry) =>
          sameLoginSite(entry.host, host) && entry.name.trim().toLowerCase() === name.toLowerCase(),
      )
    ) {
      const suffix = " (" + number++ + ")";
      name = base.slice(0, MAX_NAME - suffix.length).trimEnd() + suffix;
    }
    names.push({ host, name });
    const hint = item.data.hint;
    const needsDownload = (hint?.length ?? 0) > MAX_HINT;
    const page = defaultLoginPage(host, port);
    const preset = SECRET_AUTH_TYPES["site-login"];
    return {
      kind: "move",
      item,
      needsDownload,
      login: {
        category: preset.category,
        name,
        value: password,
        ...(hint === undefined || needsDownload ? {} : { hint }),
        policy: {
          botAccess: NEW_ITEM_ACCESS,
          bots,
          hosts: [host],
          ...(port === undefined ? {} : { port }),
          methods: ["GET"],
          inject: preset.inject,
          login: { username, page, action: page, ...LOGIN_DEFAULTS },
        },
      },
    };
  });
}

export function personalDownload(items: readonly ReadablePersonalItem[]): string {
  return JSON.stringify(
    items.map(({ category, data }) => ({ category, ...data })),
    null,
    2,
  );
}
