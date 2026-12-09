/**
 * Picks a login or a secret by name from a connected provider (MIPI-114, MIPI-125), for the Login and Secret forms. It
 * lists names only. The form reads the picked reference from the field named `value`, like a typed one. A choice row in
 * the Settings style (MIPI-130), with the loading or the failure as its detail.
 */
import { useEffect, useState } from "react";
import type { VaultChoice, VaultChoiceKind, VaultProviderInfo } from "../protocol.ts";
import { ChoiceRow } from "./settings-ui.tsx";
import { storeSetupApi } from "./vault-api.ts";

export function VaultChoicePicker({
  provider,
  kind,
  picked,
  invalid,
}: {
  readonly provider: Pick<VaultProviderInfo, "id" | "label">;
  readonly kind: VaultChoiceKind;
  readonly invalid?: boolean;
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
    <ChoiceRow
      aria-invalid={invalid}
      title={`${kind === "login" ? "Login" : "Secret"} in ${provider.label}`}
      detail={
        choices.kind === "loading"
          ? "Loading…"
          : choices.kind === "failed"
            ? choices.reason
            : undefined
      }
      name="value"
      defaultValue=""
      disabled={choices.kind !== "ready"}
      onChange={(reference) => {
        const choice = listed.find((entry) => entry.reference === reference);
        if (choice !== undefined) picked(choice);
      }}
      options={[
        {
          value: "",
          label:
            choices.kind === "ready" && listed.length === 0
              ? `No ${kind}s found`
              : `Choose a ${kind}`,
          disabled: true,
        },
        ...listed.map((choice) => ({
          value: choice.reference,
          label: choice.label,
          detail: choice.detail,
        })),
      ]}
    />
  );
}
