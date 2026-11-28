import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { type PersonalPayload, encryptPersonalItem } from "../lib/vault-crypto.ts";
import { PERSONAL_CATEGORIES, type PersonalCategory } from "../protocol.ts";
import { personalVaultApi } from "./vault-api.ts";
import type { OpenPersonalItem } from "./PersonalVault.tsx";

type Field = { readonly name: string; readonly label: string; readonly sensitive?: true };
const FIELDS: Record<PersonalCategory, readonly Field[]> = {
  login: [
    { name: "website", label: "Website" },
    { name: "username", label: "Username" },
    { name: "password", label: "Password", sensitive: true },
  ],
  payment: [
    { name: "cardholder", label: "Cardholder" },
    { name: "number", label: "Card number", sensitive: true },
    { name: "expiry", label: "Expiry" },
    { name: "securityCode", label: "Security code", sensitive: true },
  ],
  contact: [
    { name: "email", label: "Email" },
    { name: "phone", label: "Phone" },
    { name: "address", label: "Address" },
  ],
  note: [{ name: "note", label: "Note", sensitive: true }],
};

const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

export function CopyPersonalValue({ value }: { readonly value: string }) {
  const [feedback, setFeedback] = useState<string>();
  return (
    <span className="vault-actions">
      <button
        className="pill-button"
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setFeedback("Copied.");
          } catch {
            setFeedback("Clipboard unavailable.");
          }
        }}
      >
        Copy
      </button>
      {feedback === undefined ? null : <span role="status">{feedback}</span>}
    </span>
  );
}

function ItemField({ field, value }: { readonly field: Field; readonly value: string }) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <dt>{field.label}</dt>
      <dd>
        {field.sensitive && !shown ? "••••••••" : value}
        <span className="vault-actions">
          {field.sensitive ? (
            <button className="pill-button" type="button" onClick={() => setShown(!shown)}>
              {shown ? "Hide" : "Reveal"} {field.label.toLowerCase()}
            </button>
          ) : null}
          <CopyPersonalValue value={value} />
        </span>
      </dd>
    </>
  );
}

function ItemForm({
  item,
  busy,
  save,
  close,
}: {
  readonly item?: OpenPersonalItem;
  readonly busy: boolean;
  readonly save: (category: PersonalCategory, payload: PersonalPayload) => Promise<void>;
  readonly close: () => void;
}) {
  const [category, setCategory] = useState<PersonalCategory>(item?.row.category ?? "login");
  const [nameError, setNameError] = useState(false);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    if (name === "") {
      setNameError(true);
      return;
    }
    setNameError(false);
    const hint = String(form.get("hint") ?? "").trim();
    const fields = Object.fromEntries(
      FIELDS[category].map((field) => [field.name, String(form.get(field.name) ?? "")]),
    );
    void save(category, { name, ...(hint === "" ? {} : { hint }), fields });
  };
  return (
    <form className="vault-card vault-form" method="post" onSubmit={submit} autoComplete="off">
      <h3>{item === undefined ? "Add personal item" : "Edit personal item"}</h3>
      <fieldset className="vault-fields" disabled={busy}>
        {item === undefined ? (
          <label>
            Category
            <select
              value={category}
              onChange={(event) => {
                const selected = PERSONAL_CATEGORIES.find((entry) => entry === event.target.value);
                if (selected !== undefined) setCategory(selected);
              }}
            >
              {PERSONAL_CATEGORIES.map((entry) => (
                <option key={entry}>{entry}</option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          Name
          <input
            name="name"
            required
            maxLength={160}
            defaultValue={item?.data.name}
            aria-invalid={nameError}
            onChange={() => setNameError(false)}
          />
        </label>
        <label>
          Hint
          <input name="hint" maxLength={400} defaultValue={item?.data.hint} />
        </label>
        {nameError ? (
          <p className="vault-error" role="alert">
            Enter a name for this item.
          </p>
        ) : null}
        {FIELDS[category].map((field) => (
          <label key={field.name}>
            {field.label}
            {field.name === "note" ? (
              <textarea
                name={field.name}
                rows={4}
                maxLength={4096}
                defaultValue={item?.data.fields[field.name]}
                spellCheck={false}
              />
            ) : (
              <input
                name={field.name}
                type={field.sensitive ? "password" : "text"}
                maxLength={4096}
                defaultValue={item?.data.fields[field.name]}
                spellCheck={false}
                autoComplete={field.sensitive ? "new-password" : "off"}
              />
            )}
          </label>
        ))}
      </fieldset>
      <div className="vault-actions">
        <button className="primary-button" disabled={busy}>
          Save item
        </button>
        <button className="pill-button" type="button" onClick={close} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

type Editor = { kind: "add" } | { kind: "edit"; item: OpenPersonalItem };
type OpenArgs = {
  readonly vaultKey: CryptoKey;
  readonly keyVersion: number;
  readonly initialItems: OpenPersonalItem[];
  readonly unreadable: number;
  readonly passphraseBusy: boolean;
  readonly passphraseForm: (close: () => void) => ReactNode;
  readonly countChanged: (category: PersonalCategory, delta: number) => void;
};

export function UnlockedPersonalVault({
  vaultKey,
  keyVersion,
  initialItems,
  unreadable,
  passphraseBusy,
  passphraseForm,
  countChanged,
}: OpenArgs) {
  const [items, setItems] = useState(initialItems);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [selection, setSelection] = useState<string>();
  const [editor, setEditor] = useState<Editor>();
  const [deleting, setDeleting] = useState(false);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const operation = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => operation.current?.abort(), []);

  const act = async (task: (signal: AbortSignal) => Promise<void>) => {
    if (operation.current !== undefined) return;
    const controller = new AbortController();
    operation.current = controller;
    setError(undefined);
    setBusy(true);
    try {
      await task(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : "The item could not be saved.");
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        operation.current = undefined;
      }
    }
  };

  const save = (category: PersonalCategory, data: PersonalPayload) =>
    act(async (signal) => {
      const edited = editor?.kind === "edit" ? editor.item : undefined;
      const id =
        edited?.row.id ??
        "sec_" + [...random(12)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const encrypted = await encryptPersonalItem(
        crypto.subtle,
        random,
        vaultKey,
        id,
        category,
        keyVersion,
        data,
      );
      if (signal.aborted) return;
      const { item: row } =
        edited === undefined
          ? await personalVaultApi.create({ ...encrypted, id }, signal)
          : await personalVaultApi.update(id, encrypted, signal);
      if (signal.aborted) return;
      const updated = { row, data };
      setItems((current) =>
        edited === undefined
          ? [...current, updated]
          : current.map((entry) => (entry.row.id === id ? updated : entry)),
      );
      if (edited === undefined) countChanged(category, 1);
      setEditor(undefined);
      setSelection(id);
    });

  const remove = (item: OpenPersonalItem) =>
    act(async (signal) => {
      await personalVaultApi.remove(item.row.id, signal);
      if (signal.aborted) return;
      setItems((current) => current.filter(({ row }) => row.id !== item.row.id));
      countChanged(item.row.category, -1);
      setSelection(undefined);
      setDeleting(false);
    });

  const selected = items.find(({ row }) => row.id === selection);
  const query = search.trim().toLocaleLowerCase();
  const matching = items.filter(
    ({ row, data }) =>
      (category === "" || row.category === category) &&
      [data.name, data.hint ?? "", row.category].some((value) =>
        value.toLocaleLowerCase().includes(query),
      ),
  );
  return (
    <>
      <div className="vault-actions">
        <button
          className="primary-button"
          type="button"
          disabled={busy || editor !== undefined}
          onClick={() => {
            setEditor({ kind: "add" });
            setSelection(undefined);
          }}
        >
          Add personal item
        </button>
        <button
          className="pill-button"
          type="button"
          disabled={passphraseBusy}
          onClick={() => setChanging(!changing)}
        >
          {changing ? "Close passphrase form" : "Change passphrase"}
        </button>
      </div>
      {changing ? passphraseForm(() => setChanging(false)) : null}
      {error === undefined ? null : (
        <p className="vault-error" role="alert">
          {error}
        </p>
      )}
      {unreadable > 0 ? (
        <p className="vault-error" role="alert">
          Could not open {unreadable} encrypted {unreadable === 1 ? "item" : "items"}.
        </p>
      ) : null}
      {editor === undefined ? null : (
        <ItemForm
          {...(editor.kind === "edit" ? { item: editor.item } : {})}
          key={editor.kind === "edit" ? editor.item.row.id : "new"}
          busy={busy}
          save={save}
          close={() => setEditor(undefined)}
        />
      )}
      <div className="vault-card vault-field-grid">
        <label>
          Search personal items
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
        </label>
        <label>
          Filter by category
          <select value={category} onChange={(event) => setCategory(event.target.value)}>
            <option value="">All categories</option>
            {PERSONAL_CATEGORIES.map((entry) => (
              <option key={entry}>{entry}</option>
            ))}
          </select>
        </label>
      </div>
      {matching.length === 0 ? (
        <p className="vault-muted">
          {items.length === 0 ? "No personal items yet." : "No matching items."}
        </p>
      ) : null}
      <div className="vault-items">
        {matching.map(({ row, data }) => (
          <button
            className="pill-button"
            type="button"
            key={row.id}
            aria-expanded={selection === row.id}
            disabled={busy || editor !== undefined}
            onClick={() => {
              setDeleting(false);
              setSelection(selection === row.id ? undefined : row.id);
            }}
          >
            {data.name} · {row.category}
          </button>
        ))}
      </div>
      {selected === undefined || editor !== undefined ? null : (
        <article
          className="vault-card vault-item"
          key={selected.row.id}
          aria-label={selected.data.name}
        >
          <h3>{selected.data.name}</h3>
          {selected.data.hint === undefined ? null : <p>{selected.data.hint}</p>}
          <dl>
            {FIELDS[selected.row.category]
              .filter(({ name }) => selected.data.fields[name])
              .map((field) => (
                <ItemField
                  key={field.name}
                  field={field}
                  value={selected.data.fields[field.name] ?? ""}
                />
              ))}
          </dl>
          <div className="vault-actions">
            <button
              className="pill-button"
              type="button"
              disabled={busy}
              onClick={() => {
                setDeleting(false);
                setEditor({ kind: "edit", item: selected });
              }}
            >
              Edit
            </button>
            <button
              className="pill-button"
              type="button"
              disabled={busy}
              onClick={() => setDeleting(true)}
            >
              Delete
            </button>
          </div>
          {deleting ? (
            <div className="vault-delete">
              <p>Delete {selected.data.name}?</p>
              <div className="vault-actions">
                <button
                  className="pill-button vault-danger"
                  type="button"
                  disabled={busy}
                  onClick={() => void remove(selected)}
                >
                  Delete item
                </button>
                <button
                  className="pill-button"
                  type="button"
                  disabled={busy}
                  onClick={() => setDeleting(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
        </article>
      )}
    </>
  );
}
