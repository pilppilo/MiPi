import { type SubmitEvent, useId, useRef, useState } from "react";
import { ChoiceMenu } from "./ChoiceMenu.tsx";
import {
  HTTP_METHODS,
  MAX_SECRET_LENGTH,
  MIN_SECRET_LENGTH,
  type ApprovalSummary,
  type HttpMethod,
  type MissingSecretRequest,
} from "../protocol.ts";
import type { DecisionResult } from "./session/session-client.ts";
import { vaultApi } from "./vault-api.ts";
import { HEADER_NAME, SECRET_AUTH_TYPES, SECRET_PRESETS } from "./vault-presets.ts";
import { accessHelp, accessLabel } from "./vault-forms.ts";
import {
  CardError,
  CardFold,
  CardHead,
  CardRow,
  CardWarning,
  isPunycode,
} from "./ApprovalCardParts.tsx";
import { Pill } from "./settings-ui.tsx";

/** What a method lets the bot do, in plain words. */
const methodText = (method: HttpMethod): string =>
  `${method === "GET" || method === "HEAD" ? "Read" : method === "DELETE" ? "Delete" : "Change"} (${method})`;

/**
 * A bot needs a key the Vault doesn't have. The key and what it may be used for are in view; the fields a request
 * seldom needs changed are under More, and what a port or a path limits the key to shows beside the site too.
 */
export function MissingSecretCard({
  approval,
  request,
  botName,
  expiry,
  disabled,
  where,
  onDecide,
}: {
  readonly approval: ApprovalSummary;
  readonly request: MissingSecretRequest;
  readonly botName: string;
  readonly expiry: string | undefined;
  readonly disabled: boolean;
  readonly where?: string;
  readonly onDecide: (decision: "deny", note: string) => Promise<DecisionResult>;
}) {
  const heading = useId();
  const preset = SECRET_PRESETS.find(
    (candidate) => candidate.id !== "generic" && candidate.host === request.host,
  );
  const [presetId, setPresetId] = useState(
    request.inject === undefined ? (preset?.id ?? "generic") : "generic",
  );
  const [host, setHost] = useState(request.host);
  const [inject, setInject] = useState(
    request.inject ??
      (preset !== undefined && preset.id !== "generic"
        ? preset.inject
        : SECRET_AUTH_TYPES.bearer.inject),
  );
  const [methods, setMethods] = useState(request.methods);
  const [port, setPort] = useState(request.port === undefined ? "" : String(request.port));
  const [pathText, setPathText] = useState(request.paths?.join(", ") ?? "");
  const paths = pathText
    .split(/[,\n]/)
    .map((path) => path.trim())
    .filter(Boolean);
  const [open, setOpen] = useState<"methods" | "more">();
  const fold = (which: "methods" | "more") => () => setOpen(open === which ? undefined : which);
  const formRef = useRef<HTMLFormElement>(null);
  /** Save locked sends the form too, but Enter in a field must always mean Save and continue. */
  const lockedRef = useRef(false);
  // Ask on first use by default (MIPI-116): saving here approves this site, later reads on it go unasked.
  const [access, setAccess] = useState<"first-use" | "approve" | "auto">("first-use");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const canAuto =
    methods.length > 0 && methods.every((method) => method === "GET" || method === "HEAD");
  // "Allow reads" needs reads only; otherwise the card falls back to asking on first use.
  const shownAccess = canAuto || access !== "auto" ? access : "first-use";
  // Save & continue approves the site for later reads (MIPI-116), so only a secret that may read says so, and only
  // on a card with no warning: a warned card approves this one call.
  const reads = methods.some((method) => method === "GET" || method === "HEAD");
  const remembers = reads && !request.untrustedRun && !request.notFromOwner;

  function toggleMethod(method: HttpMethod, selected: boolean) {
    setMethods(
      HTTP_METHODS.filter((candidate) =>
        candidate === method ? selected : methods.includes(candidate),
      ),
    );
    if (selected && method !== "GET" && method !== "HEAD" && access === "auto") {
      setAccess("first-use");
    }
  }

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const field = (name: string) => String(fields.get(name) ?? "");
    const value = field("value");
    const header = inject.header.trim();
    if (value.length < MIN_SECRET_LENGTH) {
      setError(`Enter at least ${MIN_SECRET_LENGTH} characters.`);
      return;
    }
    if (
      methods.length === 0 ||
      !HEADER_NAME.test(header) ||
      inject.template.split("{}").length !== 2
    ) {
      setOpen(methods.length === 0 ? "methods" : "more");
      setError("Select a method, enter a valid header name, and use {} once in its template.");
      return;
    }
    const locked = lockedRef.current;
    const type =
      header.toLowerCase() === "authorization" && inject.template === "Bearer {}"
        ? "bearer"
        : inject.template === "{}"
          ? "api-key"
          : "custom";
    setBusy(true);
    setError(undefined);
    try {
      await vaultApi.answerSecretRequest(approval.id, {
        action: locked ? "save_locked" : "save_and_continue",
        secret: {
          category: SECRET_AUTH_TYPES[type].category,
          name: field("name").trim(),
          value,
          policy: {
            bots: [request.botId],
            hosts: [host.trim()],
            methods,
            botAccess: shownAccess,
            inject: { header, template: inject.template },
            ...(port === "" ? {} : { port: Number(port) }),
            ...(paths.length === 0 ? {} : { paths }),
          },
        },
      });
      form.reset();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't save the secret.");
      setBusy(false);
    }
  }

  async function deny() {
    if (busy || disabled) return;
    setBusy(true);
    setError(undefined);
    const result = await onDecide("deny", "");
    if (!result.ok) {
      setError(result.message);
      setBusy(false);
    }
  }

  const places = paths.length === 0 ? [""] : paths;
  const site = `${host.trim()}${port === "" ? "" : `:${port}`}`;
  const presetLabel = SECRET_PRESETS.find(({ id }) => id === presetId && id !== "generic")?.label;
  return (
    <article className="approval-card missing-secret-card" aria-labelledby={heading}>
      <CardHead
        id={heading}
        title={`${botName} needs a key for ${presetLabel ?? request.host}`}
        expiry={expiry}
      >
        <p className="approval-summary">{request.purpose}</p>
      </CardHead>
      {where === undefined ? null : <CardRow label="Asked in">{where}</CardRow>}
      {request.untrustedRun ? (
        <CardWarning>
          This chat read outside content, such as a web page, before asking, and the bot can still
          see it. A page can try to trick a bot into asking for a key. Enter it only if you expected
          this request.
        </CardWarning>
      ) : null}
      {request.notFromOwner ? (
        <CardWarning>
          This request didn't start with a message from you: it came from a reminder, the relay or
          another bot.
        </CardWarning>
      ) : null}
      <form
        ref={formRef}
        method="post"
        action={`/api/vault/approvals/${encodeURIComponent(approval.id)}`}
        onSubmit={(event) => void save(event)}
        onInvalidCapture={(event) => {
          // A closed field can't show what is wrong with it: More opens, then the browser says it there.
          const field = event.target;
          if (!(field instanceof HTMLInputElement) || field.closest("[hidden]") === null) return;
          event.preventDefault();
          // The browser points to the first one wrong. Unless that is this field, it is in view already.
          const fields = [...event.currentTarget.querySelectorAll("input")];
          if (fields.find(({ validity }) => !validity.valid) !== field) return;
          setOpen("more");
          requestAnimationFrame(() => field.reportValidity());
        }}
      >
        <fieldset className="approval-fields" disabled={disabled || busy}>
          <label className="approval-row">
            <span className="approval-row-title">Key</span>
            <input
              name="value"
              type="password"
              placeholder="Paste it here"
              required
              autoComplete="off"
              spellCheck={false}
              minLength={MIN_SECRET_LENGTH}
              maxLength={MAX_SECRET_LENGTH}
            />
          </label>
          <CardRow label="Only for">
            {[...new Set(places)].map((path) => (
              <code key={path} translate="no">
                {site}
                {path}
              </code>
            ))}
          </CardRow>
          {isPunycode(host.trim().toLowerCase()) ? (
            <CardWarning>
              This address uses international characters, shown in their plain form (xn--). Check
              that it is the site you expect.
            </CardWarning>
          ) : null}
          <CardFold
            label="It can"
            value={methods.length === 0 ? "Nothing yet" : methods.map(methodText).join(", ")}
            open={open === "methods"}
            onToggle={fold("methods")}
          >
            {HTTP_METHODS.map((method) => (
              <label key={method} className="approval-row approval-check">
                <span className="approval-row-title">{methodText(method)}</span>
                <input
                  type="checkbox"
                  checked={methods.includes(method)}
                  onChange={(event) => toggleMethod(method, event.currentTarget.checked)}
                />
              </label>
            ))}
          </CardFold>
          <div className="approval-row">
            <span className="approval-row-title">MiPi asks</span>
            <ChoiceMenu
              aria-label="Bot access"
              value={shownAccess}
              onChange={(next) =>
                setAccess(next === "auto" || next === "approve" ? next : "first-use")
              }
              options={[
                { value: "first-use", label: accessLabel["first-use"] },
                { value: "approve", label: accessLabel.approve },
                ...(canAuto ? [{ value: "auto", label: accessLabel.auto }] : []),
              ]}
            />
          </div>
          <CardFold
            label="More"
            value="Name, site, port, header, paths"
            open={open === "more"}
            onToggle={fold("more")}
          >
            <label className="approval-row">
              <span className="approval-row-title">Name</span>
              <input
                name="name"
                defaultValue={request.name ?? request.host.slice(0, 80)}
                maxLength={80}
                required
              />
            </label>
            <div className="approval-row">
              <span className="approval-row-title">Preset</span>
              <ChoiceMenu
                aria-label="Preset"
                value={presetId}
                onChange={(choiceValue) => {
                  const selected = SECRET_PRESETS.find(({ id }) => id === choiceValue);
                  if (selected === undefined) return;
                  setPresetId(selected.id);
                  if (selected.id === "generic") return;
                  setHost(selected.host);
                  setInject(selected.inject);
                }}
                options={SECRET_PRESETS.map(({ id, label }) => ({ value: id, label }))}
              />
            </div>
            <label className="approval-row">
              <span className="approval-row-title">Allowed site</span>
              <input
                className="is-code"
                value={host}
                onChange={(event) => {
                  setHost(event.currentTarget.value);
                  setPresetId("generic");
                }}
                required
              />
            </label>
            <label className="approval-row">
              <span className="approval-row-title">Port</span>
              <input
                type="number"
                min={1}
                max={65535}
                placeholder="443"
                value={port}
                onChange={(event) => setPort(event.currentTarget.value)}
              />
            </label>
            <label className="approval-row">
              <span className="approval-row-title">Header</span>
              <input
                className="is-code"
                value={inject.header}
                onChange={(event) => {
                  setInject({ ...inject, header: event.currentTarget.value });
                  setPresetId("generic");
                }}
                required
              />
            </label>
            <label className="approval-row">
              <span className="approval-row-title">Header template</span>
              <input
                className="is-code"
                value={inject.template}
                onChange={(event) => {
                  setInject({ ...inject, template: event.currentTarget.value });
                  setPresetId("generic");
                }}
                required
              />
            </label>
            <label className="approval-row">
              <span className="approval-row-title">Path prefixes</span>
              <input
                className="is-code"
                value={pathText}
                placeholder="Any path"
                onChange={(event) => setPathText(event.currentTarget.value)}
              />
            </label>
          </CardFold>
          <p className="approval-reason">
            Only {botName} can use it. {accessHelp[shownAccess]}
            {shownAccess === "first-use" && remembers
              ? " Save and continue counts as approving this site."
              : ""}
          </p>
          <CardError>{error}</CardError>
          <div className="approval-actions">
            <Pill className="approval-first" onClick={() => void deny()}>
              Deny
            </Pill>
            <Pill
              onClick={() => {
                lockedRef.current = true;
                formRef.current?.requestSubmit();
                lockedRef.current = false;
              }}
            >
              Save locked
            </Pill>
            <Pill primary type="submit">
              Save and continue
            </Pill>
          </div>
        </fieldset>
      </form>
    </article>
  );
}
