import { type SubmitEvent, useState } from "react";
import { MAX_BOT_NAME_CHARACTERS, MAX_BOT_PURPOSE_CHARACTERS, type Options } from "../protocol.ts";
import { CloseIcon } from "./marks.tsx";
import { profileName, profileSummary } from "./names.ts";

/** "New bot": a name and a purpose (its fixed instructions), on a toolkit the pickers offer (COD-197). */
export function NewBotForm({
  profiles,
  options,
  disabled,
  onCreate,
  onCancel,
}: {
  readonly profiles: readonly string[];
  readonly options: Options | undefined;
  readonly disabled: boolean;
  readonly onCreate: (bot: {
    readonly name: string;
    readonly purpose: string;
    readonly profile: string;
  }) => Promise<boolean>;
  readonly onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [profile, setProfile] = useState(profiles[0] ?? "default");
  const [creating, setCreating] = useState(false);
  const ready = name.trim().length > 0 && purpose.trim().length > 0 && !creating && !disabled;
  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!ready) return;
    setCreating(true);
    try {
      await onCreate({ name: name.trim(), purpose: purpose.trim(), profile });
    } finally {
      setCreating(false);
    }
  };
  return (
    <form
      id="new-bot-form"
      className="new-bot-form sheet"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-bot-heading"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <header className="sheet-header">
        <h2 id="new-bot-heading">New bot</h2>
        <button className="round-button" type="button" aria-label="Cancel" onClick={onCancel}>
          <CloseIcon />
        </button>
      </header>
      <label className="field">
        <span className="field-label">Name</span>
        <input
          value={name}
          maxLength={MAX_BOT_NAME_CHARACTERS}
          placeholder="Planner"
          onChange={(event) => setName(event.currentTarget.value)}
          required
          autoFocus
        />
      </label>
      <label className="field">
        <span className="field-label">What it's for</span>
        <textarea
          value={purpose}
          maxLength={MAX_BOT_PURPOSE_CHARACTERS}
          rows={3}
          placeholder="Plan my week and keep my Linear issues tidy."
          onChange={(event) => setPurpose(event.currentTarget.value)}
          required
        />
        <span className="field-hint">
          This becomes its standing instructions. It can't be changed later.
        </span>
      </label>
      <fieldset className="toolkit-choices">
        <legend className="field-label">What it can use</legend>
        {profiles.map((id) => {
          const summary = profileSummary(id, options);
          return (
            <label key={id} className="toolkit-choice">
              <input
                type="radio"
                name="toolkit"
                value={id}
                checked={profile === id}
                onChange={() => setProfile(id)}
              />
              <span className="toolkit-choice-text">
                <strong>{profileName(id, options)}</strong>
                {summary === undefined ? null : <span>{summary}</span>}
              </span>
            </label>
          );
        })}
      </fieldset>
      <div className="new-bot-actions">
        <button className="primary-button" type="submit" disabled={!ready}>
          {creating ? "Creating…" : "Create bot"}
        </button>
      </div>
    </form>
  );
}
