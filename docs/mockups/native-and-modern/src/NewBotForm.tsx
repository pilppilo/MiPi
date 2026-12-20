import { useState } from "react";
import { MAX_BOT_NAME_CHARACTERS, MAX_BOT_PURPOSE_CHARACTERS, type Options } from "../protocol.ts";
import { PickRow } from "./BotSheet.tsx";
import { BotMark, CheckIcon } from "./marks.tsx";
import { profileName, profileSummary } from "./names.ts";
import { Sheet, SheetBar } from "./Sheet.tsx";
import { Group } from "./settings-ui.tsx";

/** "New bot" as a sheet: the mark takes its letter as you type, and ✓ fills once it can be made. */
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
  const ready = name.trim() !== "" && purpose.trim() !== "" && !creating && !disabled;
  const create = async () => {
    if (!ready) return;
    setCreating(true);
    try {
      await onCreate({ name: name.trim(), purpose: purpose.trim(), profile });
    } finally {
      setCreating(false);
    }
  };
  return (
    <Sheet label="New bot" size="tall" onClose={onCancel}>
      {(close) => (
        <>
          <SheetBar
            title="New bot"
            onLeft={() => close()}
            action={
              <button
                type="button"
                className="n-round n-done"
                aria-label="Create bot"
                disabled={!ready}
                onClick={() => void create()}
              >
                <CheckIcon />
              </button>
            }
          />
          <div className="n-scroll">
            <div className="n-identity n-identity--new">
              <BotMark
                summary={{ id: 8, kind: "bot", name: name.trim() || " " }}
                activity={undefined}
                size="preview"
              />
              <input
                value={name}
                maxLength={MAX_BOT_NAME_CHARACTERS}
                placeholder="Name"
                aria-label="Name"
                autoComplete="off"
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </div>
            <Group
              caption="What it's for"
              footnote="These are its standing instructions. They can't be changed later."
            >
              <textarea
                className="n-note"
                rows={4}
                value={purpose}
                aria-label="What it's for"
                maxLength={MAX_BOT_PURPOSE_CHARACTERS}
                placeholder="Plan my week and keep my issues tidy"
                onChange={(event) => setPurpose(event.currentTarget.value)}
              />
            </Group>
            <Group caption="What it can use">
              {profiles.map((id) => (
                <PickRow
                  key={id}
                  title={profileName(id, options)}
                  detail={profileSummary(id, options)}
                  on={id === profile}
                  onPick={() => setProfile(id)}
                />
              ))}
            </Group>
          </div>
        </>
      )}
    </Sheet>
  );
}
