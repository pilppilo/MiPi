/**
 * Picks a login or a secret by name from a connected provider (MIPI-114, MIPI-125), for the Login and Secret forms. It
 * lists names only. The form reads the picked reference from the field named `value`, like a typed one.
 */
import { useEffect, useState } from "react";
import type { VaultChoice, VaultChoiceKind, VaultProviderInfo } from "../protocol.ts";
import { storeSetupApi } from "./vault-api.ts";

export function VaultChoicePicker({
  provider,
  kind,
  picked,
}: {
  readonly provider: Pick<VaultProviderInfo, "id" | "label">;
  readonly kind: VaultChoiceKind;
  readonly picked: (choice: VaultChoice) => void;
}) {
  const [choices, setChoices] = useState<
    | { readonly kind: "loading" }
    | { readonly kind: "ready"; readonly choices: readonly VaultChoice[] }
    | { readonly kind: "failed"; readonly reason: string }
  >({ kind: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    setChoices({ kind: "loading" });
    storeSetupApi.choices(provider.id, kind, controller.signal).then(
      ({ choices: listed }) => {
        if (!controller.signal.aborted) setChoices({ kind: "ready", choices: listed });
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setChoices({
          kind: "failed",
          reason: failure instanceof Error ? failure.message : `Couldn't list the ${kind}s.`,
        });
      },
    );
    return () => controller.abort();
  }, [provider.id, kind]);
  const listed = choices.kind === "ready" ? choices.choices : [];
  return (
    <label>
      {kind === "login" ? "Login" : "Secret"} in {provider.label}
      {choices.kind === "loading" ? <span className="vault-muted"> Loading…</span> : null}
      {choices.kind === "failed" ? (
        <span className="vault-error" role="alert">
          {" "}
          {choices.reason}
        </span>
      ) : null}
      <select
        name="value"
        defaultValue=""
        required
        disabled={choices.kind !== "ready"}
        onChange={(event) => {
          const reference = event.currentTarget.value;
          const choice = listed.find((entry) => entry.reference === reference);
          if (choice !== undefined) picked(choice);
        }}
      >
        <option value="" disabled>
          {choices.kind === "ready" && listed.length === 0
            ? `No ${kind}s found`
            : `Choose a ${kind}`}
        </option>
        {listed.map((choice) => (
          <option key={choice.reference} value={choice.reference}>
            {choice.detail === undefined ? choice.label : `${choice.label} · ${choice.detail}`}
          </option>
        ))}
      </select>
    </label>
  );
}
