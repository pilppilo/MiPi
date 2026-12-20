import { type SubmitEvent, useRef, useState } from "react";
import { MAX_BOT_NAME_CHARACTERS } from "../protocol.ts";

/** A side chat's or cobot's name: a new side chat's, or an open one's renamed. */
export function NameForm({
  label,
  name,
  disabled,
  onSave,
  onCancel,
  autoFocus = true,
  className = "",
}: {
  readonly label: string;
  readonly name?: string;
  readonly disabled: boolean;
  readonly onSave: (name: string) => void | Promise<void>;
  readonly onCancel: () => void;
  readonly autoFocus?: boolean;
  /** Beside the form's own. */
  readonly className?: string;
}) {
  const [draft, setDraft] = useState(name ?? "");
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const ready = !disabled && !saving && draft.trim().length > 0;
  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!ready || pending.current) return;
    pending.current = true;
    setSaving(true);
    try {
      await onSave(draft.trim());
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  return (
    <form className={`new-bot-form ${className}`.trimEnd()} aria-label={label} onSubmit={submit}>
      <label>
        Name
        <input
          value={draft}
          disabled={saving}
          maxLength={MAX_BOT_NAME_CHARACTERS}
          onChange={(event) => setDraft(event.currentTarget.value)}
          required
          autoFocus={autoFocus}
        />
      </label>
      <div className="new-bot-actions">
        <button type="submit" disabled={!ready}>
          {name === undefined ? "Create" : "Save"}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            if (!pending.current) onCancel();
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
