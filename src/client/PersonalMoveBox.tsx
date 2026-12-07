import { type SubmitEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  decryptPersonalItem,
  unlockPersonalPassphrase,
  unlockPersonalRecovery,
} from "../lib/vault-crypto.ts";
import type {
  BotSecretInfo,
  ConversationSummary,
  PersonalStatus,
  VaultItem,
  VaultLock,
} from "../protocol.ts";
import { planPersonalMoves, personalDownload, type ReadablePersonalItem } from "./personal-move.ts";
import { personalVaultApi } from "./vault-api.ts";
import { defaultBots } from "./vault-forms.ts";

const IDLE_MS = 15 * 60_000;
const itemCount = (status: PersonalStatus) =>
  Object.values(status.counts).reduce((sum, count) => sum + count, 0);
const reasonFor = (failure: unknown) =>
  failure instanceof Error ? failure.message : "The vault request failed.";

type ReviewedItem =
  | { readonly kind: "readable"; readonly item: ReadablePersonalItem }
  | { readonly kind: "unreadable"; readonly id: string };

const reviewedId = (row: ReviewedItem) => (row.kind === "readable" ? row.item.id : row.id);

function downloadPersonalFile(items: readonly ReadablePersonalItem[]): void {
  const file = new Blob([personalDownload(items)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "mipi-personal-vault.json";
    link.click();
  } finally {
    // WebKit may still be opening the download after click() returns.
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}

export function PersonalMoveBox({
  status,
  existing,
  conversations,
  disabled,
  onMoved,
}: {
  readonly status: VaultLock;
  readonly existing: readonly BotSecretInfo[];
  readonly conversations: readonly ConversationSummary[];
  readonly disabled: boolean;
  readonly onMoved: (item: VaultItem) => void;
}) {
  const title = useId();
  const [personal, setPersonal] = useState<PersonalStatus>();
  const [rows, setRows] = useState<readonly ReviewedItem[]>();
  const [error, setError] = useState<string>();
  const [rowErrors, setRowErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [downloadRequested, setDownloadRequested] = useState(false);
  const [downloadSaved, setDownloadSaved] = useState(false);
  const [confirmUnreadable, setConfirmUnreadable] = useState(false);
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const active = useRef<AbortController>(null);
  const form = useRef<HTMLFormElement>(null);

  const reload = useCallback(() => setRevision((current) => current + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    void personalVaultApi.status(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setPersonal(value);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(reasonFor(failure));
      },
    );
    return () => controller.abort();
  }, [revision]);

  const clear = useCallback(() => {
    active.current?.abort();
    active.current = null;
    form.current?.reset();
    setRows(undefined);
    setRowErrors(new Map());
    setDownloadRequested(false);
    setDownloadSaved(false);
    setConfirmUnreadable(false);
    setRecovery(false);
    setError(undefined);
    setBusy(false);
  }, []);

  const close = () => {
    clear();
    reload();
  };

  const reviewing = rows !== undefined;
  useEffect(() => {
    const pageHide = () => flushSync(clear);
    window.addEventListener("pagehide", pageHide);
    return () => {
      window.removeEventListener("pagehide", pageHide);
      active.current?.abort();
    };
  }, [clear]);
  useEffect(() => {
    if (!reviewing) return;
    let timer: number;
    let lastActivity = Date.now();
    const expire = () => {
      window.clearTimeout(timer);
      const remaining = IDLE_MS - (Date.now() - lastActivity);
      if (remaining <= 0) clear();
      else timer = window.setTimeout(expire, remaining);
    };
    const activity = () => {
      const now = Date.now();
      if (now - lastActivity < IDLE_MS) lastActivity = now;
      expire();
    };
    const events = ["pointerdown", "keydown", "scroll"] as const;
    for (const event of events)
      window.addEventListener(event, activity, { capture: true, passive: true });
    document.addEventListener("visibilitychange", expire);
    expire();
    return () => {
      window.clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, activity, true);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [clear, reviewing]);

  const run = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (active.current !== null) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      await work(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(reasonFor(failure));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  };

  const review = (credential: string) =>
    run(async (signal) => {
      if (personal === undefined) return;
      let key: CryptoKey | undefined;
      if (personal.configured) {
        try {
          key = recovery
            ? await unlockPersonalRecovery(crypto.subtle, personal.keys.recovery, credential)
            : await unlockPersonalPassphrase(crypto.subtle, personal.keys.passphrase, credential);
        } catch {
          throw new Error("Couldn't unlock the old vault. Check your passphrase or recovery key.");
        }
      }
      signal.throwIfAborted();
      const { items } = await personalVaultApi.list(signal);
      if (items.length === 0) {
        const updated = await personalVaultApi.status(signal);
        signal.throwIfAborted();
        setPersonal(updated);
        return;
      }
      const reviewed: ReviewedItem[] = [];
      for (const row of items) {
        signal.throwIfAborted();
        if (key !== undefined) {
          try {
            const data = await decryptPersonalItem(crypto.subtle, key, row.id, row);
            reviewed.push({ kind: "readable", item: { id: row.id, category: row.category, data } });
            continue;
          } catch {
            // One damaged row must leave the remaining items available for download.
          }
        }
        reviewed.push({ kind: "unreadable", id: row.id });
      }
      signal.throwIfAborted();
      setRows(reviewed);
    });

  const unlock = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const credential = String(new FormData(event.currentTarget).get("credential") ?? "");
    event.currentTarget.reset();
    void review(credential);
  };

  const wipeKeys = async (signal: AbortSignal) => {
    await personalVaultApi.wipeKeys(signal);
    const updated = await personalVaultApi.status(signal);
    signal.throwIfAborted();
    setPersonal(updated);
  };

  const settleRows = async (signal: AbortSignal) => {
    const updated = await personalVaultApi.status(signal);
    signal.throwIfAborted();
    setPersonal(updated);
    if (itemCount(updated) !== 0) return;
    setRows(undefined);
    setRowErrors(new Map());
    setDownloadRequested(false);
    setDownloadSaved(false);
    setConfirmUnreadable(false);
    if (updated.configured) await wipeKeys(signal);
  };

  if (personal === undefined) {
    return error === undefined ? null : (
      <div className="vault-card">
        <p className="vault-error" role="alert">
          {error}
        </p>
        <button
          className="pill-button"
          type="button"
          onClick={() => {
            setError(undefined);
            reload();
          }}
        >
          Retry old vault status
        </button>
      </div>
    );
  }
  const count = itemCount(personal);
  if (!personal.configured && count === 0) return null;

  const readable = (rows ?? []).flatMap((entry) => (entry.kind === "readable" ? [entry.item] : []));
  const unreadable = (rows?.length ?? 0) - readable.length;
  const bots = defaultBots(conversations);
  const plans = planPersonalMoves(readable, existing, bots);
  const movable = plans.filter((plan) => plan.kind === "move");
  const needsDownload = movable.some((plan) => plan.needsDownload);
  const unreadableError = rows?.find((row) => row.kind === "unreadable" && rowErrors.has(row.id));
  const canDelete =
    rows !== undefined &&
    rows.length > 0 &&
    (readable.length === 0 || downloadSaved) &&
    (unreadable === 0 || confirmUnreadable);
  const moveRestriction =
    status.state === "locked"
      ? "Vault locked. " + status.reason
      : bots.length === 0
        ? "MiPi's main bot is unavailable. You can still download or delete items."
        : disabled
          ? "Reconnect to MiPi to move logins."
          : undefined;

  const changeRows = async (
    ids: readonly string[],
    change: (id: string, signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ) => {
    setRowErrors(new Map());
    for (const id of ids) {
      signal.throwIfAborted();
      try {
        await change(id, signal);
        signal.throwIfAborted();
        setRows((current) => current?.filter((entry) => reviewedId(entry) !== id));
      } catch (failure) {
        signal.throwIfAborted();
        setRowErrors((current) => new Map(current).set(id, reasonFor(failure)));
      }
    }
    await settleRows(signal);
  };

  const move = () => {
    if (moveRestriction !== undefined || (needsDownload && !downloadSaved)) return;
    const logins = new Map(movable.map(({ item, login }) => [item.id, login]));
    void run((signal) =>
      changeRows(
        [...logins.keys()],
        async (id, currentSignal) => {
          const login = logins.get(id);
          if (login === undefined) return;
          const result = await personalVaultApi.move(id, login, currentSignal);
          currentSignal.throwIfAborted();
          onMoved(result);
        },
        signal,
      ),
    );
  };

  const remove = () => {
    if (!canDelete || rows === undefined) return;
    void run((signal) => changeRows(rows.map(reviewedId), personalVaultApi.remove, signal));
  };

  return (
    <section className="vault-card" aria-labelledby={title}>
      <h4 id={title}>Move your old personal items</h4>
      {count === 0 ? (
        <div className="vault-actions">
          <button
            className="pill-button"
            type="button"
            disabled={busy}
            onClick={() => void run(wipeKeys)}
          >
            Remove old passphrase keys
          </button>
        </div>
      ) : rows === undefined ? (
        personal.configured ? (
          <form ref={form} className="vault-fields" onSubmit={unlock}>
            <p className="vault-muted">
              Unlock your old vault to move logins or download your items.
            </p>
            <label>
              {recovery ? "Recovery key" : "Passphrase"}
              <input
                key={String(recovery)}
                name="credential"
                type="password"
                autoComplete="off"
                required
                disabled={busy}
              />
            </label>
            <div className="vault-actions">
              <button className="pill-button" type="submit" disabled={busy}>
                Unlock old vault
              </button>
              <button
                className="pill-button"
                type="button"
                disabled={busy}
                onClick={() => {
                  form.current?.reset();
                  setRecovery(!recovery);
                }}
              >
                {recovery ? "Use passphrase" : "Use recovery key"}
              </button>
            </div>
          </form>
        ) : (
          <>
            <p className="vault-muted">
              The old passphrase keys are missing. The remaining items are unreadable.
            </p>
            <div className="vault-actions">
              <button
                className="pill-button"
                type="button"
                disabled={busy}
                onClick={() => void review("")}
              >
                Review unreadable items
              </button>
            </div>
          </>
        )
      ) : (
        <>
          {moveRestriction === undefined ? null : <p className="vault-muted">{moveRestriction}</p>}
          {unreadable === 0 ? null : (
            <p className="vault-muted">
              {unreadable} unreadable {unreadable === 1 ? "item" : "items"}. The download cannot
              include unreadable items.
            </p>
          )}
          {plans.length === 0 ? null : (
            <ul>
              {plans.map((plan) => (
                <li key={plan.item.id}>
                  <strong>{plan.item.data.name.trim() || plan.item.category}</strong>
                  {" · "}
                  {rowErrors.get(plan.item.id) ??
                    (plan.kind === "download" ? plan.reason : "Can move as " + plan.login.name)}
                </li>
              ))}
            </ul>
          )}
          {unreadableError === undefined ? null : (
            <p className="vault-error" role="alert">
              {rowErrors.get(reviewedId(unreadableError))}
            </p>
          )}
          {readable.length === 0 ? null : (
            <p className="vault-warning">
              The JSON file is unencrypted. Delete it after storing it safely.
            </p>
          )}
          {needsDownload && !downloadSaved ? (
            <p className="vault-muted">Download first to keep notes longer than 120 characters.</p>
          ) : null}
          {downloadRequested && readable.length > 0 ? (
            <label className="vault-check">
              <input
                type="checkbox"
                checked={downloadSaved}
                disabled={busy}
                onChange={(event) => setDownloadSaved(event.currentTarget.checked)}
              />
              I saved the JSON file somewhere safe.
            </label>
          ) : null}
          {unreadable > 0 ? (
            <label className="vault-check">
              <input
                type="checkbox"
                checked={confirmUnreadable}
                disabled={busy}
                onChange={(event) => setConfirmUnreadable(event.currentTarget.checked)}
              />
              Permanently delete the unreadable items.
            </label>
          ) : null}
          <div className="vault-actions">
            {movable.length === 0 ? null : (
              <button
                className="pill-button"
                type="button"
                onClick={move}
                disabled={
                  busy || moveRestriction !== undefined || (needsDownload && !downloadSaved)
                }
              >
                Move logins
              </button>
            )}
            {readable.length === 0 ? null : (
              <button
                className="pill-button"
                type="button"
                disabled={busy}
                onClick={() => {
                  try {
                    downloadPersonalFile(readable);
                    setDownloadRequested(true);
                  } catch (failure) {
                    setError(reasonFor(failure));
                  }
                }}
              >
                Download
              </button>
            )}
            <button
              className="pill-button vault-danger"
              type="button"
              onClick={remove}
              disabled={busy || !canDelete}
            >
              Delete the rest
            </button>
            <button className="pill-button" type="button" onClick={close}>
              Close
            </button>
          </div>
        </>
      )}
      {error === undefined ? null : (
        <p className="vault-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
