/**
 * The login card (MIPI-117): a bot needs a website login the Vault doesn't have. The owner enters a username and a
 * password for the site the bot asked for, which is fixed and shown in full (ASCII, so an international name shows as
 * punycode), or denies. The values are read from the form when it is sent and go only to the Vault's approval endpoint,
 * never into React state, the socket or the transcript; the form is cleared once they are sent.
 *
 * Submitting is the owner's first-use approval of the site for this task. "Save to vault" adds a new Login (never
 * replacing one); unticked, the login lasts this task only. The owner may untick any change the bot asked for; a read
 * it asked for stays.
 */
import { type SubmitEvent, useId, useState } from "react";
import { ChoiceMenu } from "./ChoiceMenu.tsx";
import {
  HTTP_METHODS,
  type HttpMethod,
  MAX_SECRET_LENGTH,
  TEMPORARY_LOGIN_TTL_MS,
  type ApprovalSummary,
  type LoginRequest,
} from "../protocol.ts";
import type { DecisionResult } from "./session/session-client.ts";
import { vaultApi } from "./vault-api.ts";
import { accessLabel } from "./vault-forms.ts";
import { CardError, CardHead, CardRow, CardWarning, isPunycode } from "./ApprovalCardParts.tsx";
import { Pill } from "./settings-ui.tsx";

export function LoginRequestCard({
  approval,
  request,
  botName,
  expiry,
  disabled,
  where,
  onDecide,
}: {
  readonly approval: ApprovalSummary;
  readonly request: LoginRequest;
  readonly botName: string;
  readonly expiry: string | undefined;
  readonly disabled: boolean;
  readonly where?: string;
  readonly onDecide: (decision: "deny", note: string) => Promise<DecisionResult>;
}) {
  const isRead = (method: HttpMethod) => method === "GET" || method === "HEAD";
  const reads: readonly HttpMethod[] = request.methods.filter(isRead);
  // A warned card approves no read (MIPI-117): signing in on it isn't consent to what the bot does next.
  const warned = request.untrustedRun || request.notFromOwner;
  const askedWrites = request.methods.filter((method) => !isRead(method));
  const heading = useId();
  const [writes, setWrites] = useState<readonly HttpMethod[]>(askedWrites);
  const methods = HTTP_METHODS.filter(
    (method) => reads.includes(method) || writes.includes(method),
  );
  const [save, setSave] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const minutes = Math.round(TEMPORARY_LOGIN_TTL_MS / 60_000);

  async function signIn(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const field = (name: string) => String(fields.get(name) ?? "");
    const username = field("username").trim();
    const password = field("password");
    if (username === "" || password === "") {
      setError("Enter the username and the password.");
      return;
    }
    const access = field("access") === "approve" ? "approve" : "first-use";
    if (methods.length === 0) {
      setError("Leave at least one method ticked.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await vaultApi.answerLoginRequest(approval.id, {
        action: "sign_in",
        login: {
          username,
          password,
          save,
          ...(save ? { name: field("name").trim(), access } : {}),
          // Only when the owner unticked a change: the card's methods otherwise.
          ...(methods.length === request.methods.length ? {} : { methods }),
        },
      });
      // Taken: the card leaves with the next list. Nothing of the login stays in the page.
      form.reset();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't use the login.");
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
    <article className="approval-card login-request-card" aria-labelledby={heading}>
      <CardHead id={heading} title={`${botName} needs a login`} expiry={expiry}>
        <p className="approval-summary">{request.purpose}</p>
      </CardHead>
      {where === undefined ? null : <CardRow label="Asked in">{where}</CardRow>}
      <CardRow label="Site">
        <code translate="no">{request.site}</code>
      </CardRow>
      {request.readPaths === undefined ? null : (
        <CardRow label="Allowed read paths">
          {request.readPaths.map((path) => (
            <code key={path} translate="no">
              {path}
            </code>
          ))}
        </CardRow>
      )}
      {isPunycode(request.site) ? (
        <CardWarning>
          This address uses international characters, shown in their plain form (xn--). Check that
          it is the site you expect.
        </CardWarning>
      ) : null}
      {request.untrustedRun ? (
        <CardWarning>
          This chat read outside content, such as a web page, before asking, and the bot can still
          see it until a fresh chat. A page can try to trick a bot into asking for a password. Enter
          it only if you expected this sign-in.
        </CardWarning>
      ) : null}
      {request.notFromOwner ? (
        <CardWarning>
          This request didn't start with a message from you: it came from a reminder, the relay or
          another bot.
        </CardWarning>
      ) : null}
      <form
        method="post"
        action={`/api/vault/approvals/${encodeURIComponent(approval.id)}`}
        onSubmit={(event) => void signIn(event)}
      >
        <fieldset className="approval-fields" disabled={disabled || busy}>
          <label className="approval-row">
            <span className="approval-row-title">Username</span>
            <input
              name="username"
              placeholder="Required"
              required
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={256}
            />
          </label>
          <label className="approval-row">
            <span className="approval-row-title">Password</span>
            <input
              name="password"
              type="password"
              placeholder="Required"
              required
              autoComplete="new-password"
              spellCheck={false}
              maxLength={MAX_SECRET_LENGTH}
            />
          </label>
          <label className="approval-row approval-check">
            <span className="approval-row-title">Save to Vault</span>
            <input
              type="checkbox"
              name="save"
              checked={save}
              onChange={(event) => setSave(event.currentTarget.checked)}
            />
          </label>
          {save ? (
            <>
              <label className="approval-row">
                <span className="approval-row-title">Name</span>
                <input
                  name="name"
                  defaultValue={(request.name ?? request.site).slice(0, 80)}
                  maxLength={80}
                  required
                />
              </label>
              <p className="approval-reason">
                What bots see, never the username. A second login for this site needs a name of its
                own, such as &ldquo;{request.site} (work)&rdquo;.
              </p>
              <div className="approval-row">
                <span className="approval-row-title">MiPi asks</span>
                <ChoiceMenu
                  aria-label="When MiPi asks you"
                  name="access"
                  defaultValue="first-use"
                  options={[
                    { value: "first-use", label: accessLabel["first-use"] },
                    { value: "approve", label: accessLabel.approve },
                  ]}
                />
              </div>
            </>
          ) : null}
          {askedWrites.map((method) => (
            <label key={method} className="approval-row approval-check">
              <span className="approval-row-title">May ask to make changes ({method})</span>
              <input
                type="checkbox"
                checked={writes.includes(method)}
                onChange={(event) => {
                  const ticked = event.currentTarget.checked;
                  setWrites(
                    askedWrites.filter((candidate) =>
                      candidate === method ? ticked : writes.includes(candidate),
                    ),
                  );
                }}
              />
            </label>
          ))}
          {/* A warned card approves no read: at full strength, with the warnings it follows from. */}
          {warned && reads.length > 0 ? (
            <CardWarning>
              Because of this, signing in here approves no read: every read and every change asks
              you first.
            </CardWarning>
          ) : null}
          <p className="approval-reason">
            {`It asks to use the login for ${methods.length === 0 ? "nothing" : methods.join(", ")}`}
            {writes.length === 0 ? "." : `; ${writes.join(", ")} always asks you first.`}{" "}
            {save
              ? `MiPi adds a new login to the Vault for ${botName} with these methods and never replaces one.`
              : `Not saved: MiPi keeps it encrypted for this task only, at most ${minutes} minutes.`}
            {reads.length === 0
              ? " It can't read with this login. Every change asks you first."
              : warned
                ? ""
                : request.readPaths !== undefined
                  ? " Signing in here lets the bot read the paths above (a path ending in /* includes everything under it) for this task, until it reads anything else. Any other read and every change asks you first."
                  : " Signing in here approves the bot's first read on this site. Each later read and every change asks you first."}
            {request.notFromOwner
              ? ""
              : " It also lets MiPi sign in once with this login in the browser on this site during this task, even if it has already read a page."}
          </p>
          <CardError>{error}</CardError>
          <div className="approval-actions">
            <Pill onClick={() => void deny()}>Deny</Pill>
            <Pill primary type="submit">
              Sign in
            </Pill>
          </div>
        </fieldset>
      </form>
    </article>
  );
}
