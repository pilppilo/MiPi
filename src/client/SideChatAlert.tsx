import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModalLayer } from "./modal-layer.ts";
import { NameForm } from "./NameForm.tsx";
import { Footnote } from "./settings-ui.tsx";
import "./sheet.css";

/** As long as its way out in `sheet.css`. */
const LEAVE_MS = 180;

/** A phone asks for a new side chat's name in an alert (MIPI-168), with the keyboard up at once. */
export function SideChatAlert({
  disabled,
  error,
  onCreate,
  onCreated,
  onClose,
}: {
  readonly disabled: boolean;
  readonly error?: string | undefined;
  readonly onCreate: (name: string) => Promise<boolean>;
  readonly onCreated: () => void;
  readonly onClose: () => void;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const alertRef = useRef<HTMLDivElement | null>(null);
  const fieldRef = useRef<HTMLElement | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [refused, setRefused] = useState(false);
  const pending = useRef(false);
  const made = useRef(false);
  const callbacks = useRef({ onClose, onCreated });
  useLayoutEffect(() => {
    callbacks.current = { onClose, onCreated };
  }, [onClose, onCreated]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const close = (): void => {
    const alert = alertRef.current;
    if (alert === null || timer.current !== undefined || pending.current) return;
    alert.inert = true;
    setLeaving(true);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    timer.current = setTimeout(
      () => {
        callbacks.current.onClose();
        if (made.current) callbacks.current.onCreated();
      },
      reduced ? 0 : LEAVE_MS,
    );
  };
  useModalLayer(layerRef, () => close(), { focus: fieldRef });
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  return createPortal(
    <div
      ref={layerRef}
      className={leaving ? "phone-alert-layer is-leaving" : "phone-alert-layer"}
      role="dialog"
      aria-modal="true"
      aria-label="New side chat"
      tabIndex={-1}
    >
      <div
        className="phone-alert"
        ref={(element) => {
          alertRef.current = element;
          fieldRef.current = element?.querySelector("input") ?? null;
        }}
      >
        <h2>New side chat</h2>
        {refused ? (
          <Footnote tone="danger" role="alert">
            {error ?? "Couldn't create the side chat. Try again."}
          </Footnote>
        ) : null}
        <NameForm
          className="phone-name-form"
          label="New side chat"
          autoFocus={false}
          disabled={disabled || leaving}
          onSave={async (name) => {
            if (pending.current || timer.current !== undefined) return;
            pending.current = true;
            setRefused(false);
            try {
              made.current = await onCreate(name);
              setRefused(!made.current);
            } finally {
              pending.current = false;
            }
            if (made.current) close();
          }}
          onCancel={() => close()}
        />
      </div>
    </div>,
    document.body,
  );
}
