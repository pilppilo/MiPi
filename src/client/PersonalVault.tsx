import { useEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import {
  decryptPersonalItem,
  setupPersonalVault,
  unlockPersonalPassphrase,
  unlockPersonalRecovery,
  wrapPersonalPassphrase,
  type PersonalPayload,
} from "../lib/vault-crypto.ts";
import { PERSONAL_CATEGORIES, type PersonalItem, type PersonalStatus } from "../protocol.ts";
import { personalVaultApi } from "./vault-api.ts";
import { CopyPersonalValue, UnlockedPersonalVault } from "./PersonalVaultItems.tsx";

const PERSONAL_IDLE_MS = 15 * 60 * 1000;
const MIN_PASSPHRASE_LENGTH = 12;

type Setup = Awaited<ReturnType<typeof setupPersonalVault>>;
export type OpenPersonalItem = { readonly row: PersonalItem; readonly data: PersonalPayload };
type View =
  | { kind: "locked" }
  | { kind: "recovery" }
  | { kind: "setup"; draft: Setup }
  | { kind: "new-passphrase"; key: CryptoKey }
  | { kind: "unlocked"; key: CryptoKey; items: OpenPersonalItem[]; unreadable: number };

const LOCKED = { kind: "locked" } as const;
const personalRandom = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const errorText = (failure: unknown) =>
  failure instanceof Error && failure.name !== "OperationError"
    ? failure.message
    : "The key could not open the personal vault.";

export function PassphraseForm({
  title,
  submit,
  busy,
  save,
  cancel,
}: {
  readonly title: string;
  readonly submit: string;
  readonly busy: boolean;
  readonly save: (phrase: string) => void;
  readonly cancel?: () => void;
}) {
  const [error, setError] = useState<string>();
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const phrase = String(values.get("passphrase") ?? "");
    if (phrase.trim().length < MIN_PASSPHRASE_LENGTH) {
      setError("Use at least 12 characters, excluding spaces at the start or end.");
      return;
    }
    if (phrase !== values.get("confirm")) {
      setError("The passphrases do not match.");
      return;
    }
    setError(undefined);
    form.reset();
    save(phrase);
  };
  return (
    <form className="vault-card vault-form" method="post" onSubmit={onSubmit}>
      <h3>{title}</h3>
      <p>Use at least 12 characters.</p>
      <fieldset className="vault-fields" disabled={busy}>
        <label>
          New passphrase
          <input
            type="password"
            name="passphrase"
            autoComplete="new-password"
            required
            minLength={MIN_PASSPHRASE_LENGTH}
            maxLength={1024}
          />
        </label>
        <label>
          Confirm passphrase
          <input
            type="password"
            name="confirm"
            autoComplete="new-password"
            required
            minLength={MIN_PASSPHRASE_LENGTH}
            maxLength={1024}
          />
        </label>
      </fieldset>
      {error === undefined ? null : (
        <p className="vault-error" role="alert">
          {error}
        </p>
      )}
      <div className="vault-actions">
        <button className="primary-button" disabled={busy}>
          {submit}
        </button>
        {cancel === undefined ? null : (
          <button className="pill-button" type="button" onClick={cancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

export function PersonalUnlockForm({
  counts,
  recovery,
  busy,
  unlock,
  toggle,
}: {
  readonly counts: PersonalStatus["counts"];
  readonly recovery: boolean;
  readonly busy: boolean;
  readonly unlock: (event: FormEvent<HTMLFormElement>) => void;
  readonly toggle: () => void;
}) {
  return (
    <form className="vault-card vault-form" method="post" onSubmit={unlock}>
      <h3>Personal vault locked</h3>
      <p>{PERSONAL_CATEGORIES.map((category) => `${counts[category]} ${category}`).join(" · ")}</p>
      <label>
        {recovery ? "Recovery key" : "Passphrase"}
        <input
          name="credential"
          type="password"
          autoComplete="off"
          spellCheck={false}
          required
          maxLength={1024}
        />
      </label>
      <div className="vault-actions">
        <button className="primary-button" disabled={busy}>
          {recovery ? "Recover vault" : "Unlock"}
        </button>
        <button className="pill-button" type="button" disabled={busy} onClick={toggle}>
          {recovery ? "Use passphrase" : "Use recovery key"}
        </button>
      </div>
    </form>
  );
}

export function PersonalRecoveryKey({
  value,
  busy,
  save,
}: {
  readonly value: string;
  readonly busy: boolean;
  readonly save: () => void;
}) {
  const [saved, setSaved] = useState(false);
  return (
    <section className="vault-card vault-form vault-key" aria-label="Save your recovery key">
      <h3>Save your recovery key</h3>
      <p>
        This key is shown once. Keep it somewhere safe. If you lose both your passphrase and this
        key, your items cannot be recovered.
      </p>
      <label>
        Recovery key
        <input
          readOnly
          value={value}
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
      </label>
      <CopyPersonalValue value={value} />
      <label className="vault-check">
        <input
          type="checkbox"
          checked={saved}
          onChange={(event) => setSaved(event.target.checked)}
        />
        I saved my recovery key
      </label>
      <button className="primary-button" type="button" disabled={busy || !saved} onClick={save}>
        Finish setup
      </button>
    </section>
  );
}

export function PersonalVault() {
  const [status, setStatus] = useState<PersonalStatus>();
  const [view, setView] = useState<View>(LOCKED);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [passphraseUpdated, setPassphraseUpdated] = useState(false);
  const operation = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    void personalVaultApi.status(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setStatus(result);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(errorText(failure));
      },
    );
    return () => {
      controller.abort();
      operation.current?.abort();
    };
  }, [attempt]);

  const lock = () => {
    operation.current?.abort();
    operation.current = undefined;
    setView(LOCKED);
    setPassphraseUpdated(false);
    setBusy(false);
    setError(undefined);
  };

  const active = view.kind !== "locked" && view.kind !== "recovery";
  useEffect(() => {
    const pageHide = () => flushSync(lock);
    window.addEventListener("pagehide", pageHide);
    if (!active) return () => window.removeEventListener("pagehide", pageHide);

    let timer: number;
    let lastActivity = Date.now();
    const expire = () => {
      window.clearTimeout(timer);
      const remaining = PERSONAL_IDLE_MS - (Date.now() - lastActivity);
      if (remaining <= 0) lock();
      else timer = window.setTimeout(expire, remaining);
    };
    const activity = () => {
      if (Date.now() - lastActivity >= PERSONAL_IDLE_MS) {
        expire();
        return;
      }
      window.clearTimeout(timer);
      lastActivity = Date.now();
      timer = window.setTimeout(expire, PERSONAL_IDLE_MS);
    };
    timer = window.setTimeout(expire, PERSONAL_IDLE_MS);
    const events = ["pointerdown", "keydown", "scroll"] as const;
    for (const event of events)
      window.addEventListener(event, activity, { capture: true, passive: true });
    document.addEventListener("visibilitychange", expire);
    return () => {
      window.clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, activity, true);
      document.removeEventListener("visibilitychange", expire);
      window.removeEventListener("pagehide", pageHide);
    };
  }, [active]);

  const run = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (operation.current !== undefined) return;
    const controller = new AbortController();
    operation.current = controller;
    setError(undefined);
    setPassphraseUpdated(false);
    setBusy(true);
    try {
      await work(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorText(failure));
    } finally {
      if (!controller.signal.aborted) {
        operation.current = undefined;
        setBusy(false);
      }
    }
  };

  const openItems = async (key: CryptoKey, signal: AbortSignal) => {
    const { items } = await personalVaultApi.list(signal);
    const opened: OpenPersonalItem[] = [];
    let unreadable = 0;
    for (const row of items) {
      if (signal.aborted) return;
      try {
        opened.push({ row, data: await decryptPersonalItem(crypto.subtle, key, row.id, row) });
      } catch {
        unreadable += 1;
      }
    }
    if (!signal.aborted) setView({ kind: "unlocked", key, items: opened, unreadable });
  };

  const setup = (passphrase: string) =>
    run(async (signal) => {
      const draft = await setupPersonalVault(crypto.subtle, personalRandom, passphrase);
      if (!signal.aborted) setView({ kind: "setup", draft });
    });

  const saveSetup = (draft: Setup) =>
    run(async (signal) => {
      const result = await personalVaultApi.setup(draft.keys, signal);
      if (signal.aborted) return;
      setStatus(result);
      setView({ kind: "unlocked", key: draft.key, items: [], unreadable: 0 });
    });

  const submitUnlock = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (status?.configured !== true) return;
    const form = event.currentTarget;
    const credential = String(new FormData(form).get("credential") ?? "");
    const recovery = view.kind === "recovery";
    form.reset();
    void run(async (signal) => {
      const latest = await personalVaultApi.status(signal);
      if (signal.aborted) return;
      setStatus(latest);
      if (!latest.configured) throw new Error("The personal vault is no longer configured.");
      const key = recovery
        ? await unlockPersonalRecovery(crypto.subtle, latest.keys.recovery, credential)
        : await unlockPersonalPassphrase(crypto.subtle, latest.keys.passphrase, credential);
      if (signal.aborted) return;
      if (recovery) setView({ kind: "new-passphrase", key });
      else await openItems(key, signal);
    });
  };

  const changePassphrase = (key: CryptoKey, passphrase: string, onSaved?: () => void) =>
    run(async (signal) => {
      if (status?.configured !== true) return;
      const newKey = await wrapPersonalPassphrase(
        crypto.subtle,
        personalRandom,
        key,
        status.keys.passphrase.keyVersion,
        passphrase,
      );
      if (signal.aborted) return;
      const result = await personalVaultApi.changeKeys({ passphrase: newKey }, signal);
      if (signal.aborted) return;
      setStatus(result);
      if (onSaved === undefined) await openItems(key, signal);
      else {
        setPassphraseUpdated(true);
        onSaved();
      }
    });

  return (
    <>
      <header className="vault-toolbar">
        <h2>Personal vault</h2>
        {active ? (
          <button className="pill-button" type="button" onClick={lock}>
            Lock
          </button>
        ) : null}
      </header>
      {error === undefined ? null : (
        <p className="vault-error" role="alert">
          {error}
        </p>
      )}
      {passphraseUpdated ? <p role="status">Passphrase updated.</p> : null}
      {status === undefined ? (
        error === undefined ? (
          <p role="status">Loading personal vault…</p>
        ) : (
          <button
            className="pill-button"
            type="button"
            onClick={() => {
              setError(undefined);
              setAttempt((current) => current + 1);
            }}
          >
            Retry personal vault
          </button>
        )
      ) : view.kind === "setup" ? (
        <PersonalRecoveryKey
          value={view.draft.recoveryKey}
          busy={busy}
          save={() => void saveSetup(view.draft)}
        />
      ) : !status.configured ? (
        <PassphraseForm
          title="Set up personal vault"
          submit="Create recovery key"
          busy={busy}
          save={(phrase) => void setup(phrase)}
        />
      ) : view.kind === "new-passphrase" ? (
        <PassphraseForm
          title="Recover personal vault"
          submit="Save passphrase and unlock"
          busy={busy}
          save={(phrase) => void changePassphrase(view.key, phrase)}
          cancel={lock}
        />
      ) : view.kind === "unlocked" ? (
        <UnlockedPersonalVault
          vaultKey={view.key}
          keyVersion={status.keys.passphrase.keyVersion}
          initialItems={view.items}
          unreadable={view.unreadable}
          passphraseBusy={busy}
          passphraseForm={(close) => (
            <PassphraseForm
              title="Change passphrase"
              submit="Save passphrase"
              busy={busy}
              cancel={close}
              save={(phrase) => {
                void changePassphrase(view.key, phrase, close);
              }}
            />
          )}
          countChanged={(category, delta) =>
            setStatus((current) =>
              current === undefined
                ? current
                : {
                    ...current,
                    counts: {
                      ...current.counts,
                      [category]: current.counts[category] + delta,
                    },
                  },
            )
          }
        />
      ) : (
        <PersonalUnlockForm
          key={view.kind}
          counts={status.counts}
          recovery={view.kind === "recovery"}
          busy={busy}
          unlock={submitUnlock}
          toggle={() => {
            setError(undefined);
            setView(view.kind === "recovery" ? LOCKED : { kind: "recovery" });
          }}
        />
      )}
    </>
  );
}
