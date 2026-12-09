import { ChoiceMenu } from "./ChoiceMenu.tsx";
import { type SubmitEvent, useId, useState } from "react";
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
    const paths = field("path")
      .split(/[,\n]/)
      .map((path) => path.trim())
      .filter(Boolean);
    const port = field("port");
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
      setError("Select a method, enter a valid header name, and use {} once in its template.");
      return;
    }
    const locked = event.nativeEvent.submitter?.getAttribute("value") === "save_locked";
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

  return (
    <article className="approval-card missing-secret-card" aria-labelledby={heading}>
      <header>
        <h3 id={heading}>Vault secret needed</h3>
      </header>
      {where === undefined ? null : <p className="approval-reason">{where}</p>}
      {request.untrustedRun ? (
        <p className="vault-warning" role="note">
          This chat read outside content, such as a web page, before asking, and the bot can still
          see it until a fresh chat. A page can try to trick a bot into asking for a key. Enter it
          only if you expected this request.
        </p>
      ) : null}
      {request.notFromOwner ? (
        <p className="vault-warning" role="note">
          This request didn't start with a message from you: it came from a reminder, the relay or
          another bot.
        </p>
      ) : null}
      <p className="approval-summary">{request.purpose}</p>
      {expiry === undefined ? null : <p className="approval-expiry">{expiry}</p>}
      <form
        method="post"
        action={`/api/vault/approvals/${encodeURIComponent(approval.id)}`}
        onSubmit={(event) => void save(event)}
      >
        <fieldset className="vault-fields" disabled={disabled || busy}>
          <label>
            Secret value
            <input
              name="value"
              type="password"
              required
              autoComplete="off"
              spellCheck={false}
              minLength={MIN_SECRET_LENGTH}
              maxLength={MAX_SECRET_LENGTH}
            />
          </label>
          <div className="vault-field-grid">
            <label>
              Name
              <input
                name="name"
                defaultValue={request.name ?? request.host.slice(0, 80)}
                maxLength={80}
                required
              />
            </label>
            <label>
              Preset
              <ChoiceMenu
                aria-label="Preset"
                variant="field"
                value={presetId}
                onChange={(choiceValue) => {
                  const selected = SECRET_PRESETS.find(({ id }) => id === choiceValue);
                  if (selected === undefined) return;
                  setPresetId(selected.id);
                  if (selected.id === "generic") return;
                  setHost(selected.host);
                  setInject(selected.inject);
                }}
                options={SECRET_PRESETS.map(({ id, label }) => ({ value: id, label: label }))}
              />
            </label>
            <label>
              Allowed host
              <input
                value={host}
                onChange={(event) => {
                  setHost(event.currentTarget.value);
                  setPresetId("generic");
                }}
                required
              />
            </label>
            <label>
              Port
              <input
                type="number"
                name="port"
                min={1}
                max={65535}
                placeholder="443"
                defaultValue={request.port}
              />
            </label>
            <label>
              Header
              <input
                value={inject.header}
                onChange={(event) => {
                  setInject({ ...inject, header: event.currentTarget.value });
                  setPresetId("generic");
                }}
                required
              />
            </label>
            <label>
              Header template
              <input
                value={inject.template}
                onChange={(event) => {
                  setInject({ ...inject, template: event.currentTarget.value });
                  setPresetId("generic");
                }}
                required
              />
            </label>
            <label>
              Path prefixes
              <input name="path" defaultValue={request.paths?.join(", ")} placeholder="Any path" />
            </label>
            <label>
              Bot access
              <ChoiceMenu
                aria-label="Bot access"
                variant="field"
                value={shownAccess}
                onChange={(choiceValue) => {
                  const next = choiceValue;
                  setAccess(next === "auto" || next === "approve" ? next : "first-use");
                }}
                options={[
                  { value: "first-use", label: accessLabel["first-use"] },
                  { value: "approve", label: accessLabel.approve },
                  ...(canAuto ? [{ value: "auto", label: accessLabel.auto }] : []),
                ]}
              />
              <span className="vault-muted">
                {accessHelp[shownAccess]}
                {shownAccess === "first-use" && remembers
                  ? " Save & continue counts as approving this site."
                  : ""}
              </span>
            </label>
          </div>
          <fieldset className="vault-choices">
            <legend>HTTP methods</legend>
            {HTTP_METHODS.map((method) => (
              <label key={method} className="vault-check">
                <input
                  type="checkbox"
                  checked={methods.includes(method)}
                  onChange={(event) => toggleMethod(method, event.currentTarget.checked)}
                />
                {method}
              </label>
            ))}
          </fieldset>
          <p className="approval-reason">Access is scoped to {botName}.</p>
          <div className="approval-actions">
            <button type="submit" value="save_and_continue">
              Save &amp; continue
            </button>
            <button className="approval-deny" type="submit" value="save_locked">
              Save locked
            </button>
            <button className="approval-deny" type="button" onClick={() => void deny()}>
              Deny
            </button>
          </div>
        </fieldset>
      </form>
      {error === undefined ? null : (
        <p className="approval-error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}
