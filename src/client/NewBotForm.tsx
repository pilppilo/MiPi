import { type SubmitEvent, useState } from "react";
import { MAX_BOT_NAME_CHARACTERS, MAX_BOT_PURPOSE_CHARACTERS, type Options } from "../protocol.ts";
import { BotMark, CheckIcon, CloseIcon, PHONE_LAYOUT } from "./marks.tsx";
import { Sheet } from "./Sheet.tsx";
import { useMedia } from "./useMedia.ts";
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
  const phone = useMedia(PHONE_LAYOUT);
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
  const form = (
    <form
      id="new-bot-form"
      className={phone ? "new-bot-form phone-sheet-scroll" : "new-bot-form sheet"}
      {...(phone
        ? {}
        : { role: "dialog", "aria-modal": true, "aria-labelledby": "new-bot-heading" })}
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      {phone ? (
        <div className="bot-sheet-identity">
          <BotMark
            summary={{ id: 0, kind: "bot", name: name || "New bot" }}
            activity={undefined}
            size="preview"
          />
          <h2>{name || "New bot"}</h2>
        </div>
      ) : (
        <header className="sheet-header">
          <h2 id="new-bot-heading">New bot</h2>
          <button className="round-button" type="button" aria-label="Cancel" onClick={onCancel}>
            <CloseIcon />
          </button>
        </header>
      )}
      <label className="field">
        <span className="field-label">Name</span>
        <input
          value={name}
          maxLength={MAX_BOT_NAME_CHARACTERS}
          placeholder="Planner"
          onChange={(event) => setName(event.currentTarget.value)}
          required
          autoFocus={!phone}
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
      {!phone ? (
        <div className="new-bot-actions">
          <button className="primary-button" type="submit" disabled={!ready}>
            {creating ? "Creating…" : "Create bot"}
          </button>
        </div>
      ) : null}
    </form>
  );
  return phone ? (
    <Sheet
      title="New bot"
      size="tall"
      onClose={onCancel}
      action={
        <button
          className="phone-round"
          type="submit"
          form="new-bot-form"
          disabled={!ready}
          aria-label="Create bot"
        >
          <CheckIcon />
        </button>
      }
    >
      {form}
    </Sheet>
  ) : (
    form
  );
}
