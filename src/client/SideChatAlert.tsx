import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModalLayer } from "./modal-layer.ts";
import { NameForm } from "./NameForm.tsx";
import "./sheet.css";

/** As long as its way out in `sheet.css`. */
const LEAVE_MS = 180;

/** A phone asks for a new side chat's name in an alert (MIPI-168), with the keyboard up at once. */
export function SideChatAlert({
  disabled,
  onCreate,
  onCreated,
  onClose,
}: {
  readonly disabled: boolean;
  readonly onCreate: (name: string) => Promise<boolean>;
  readonly onCreated: () => void;
  readonly onClose: () => void;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLElement | null>(null);
  const [leaving, setLeaving] = useState(false);
  const pending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const close = (then?: () => void): void => {
    const layer = layerRef.current;
    if (layer === null || timer.current !== undefined || pending.current) return;
    layer.inert = true;
    setLeaving(true);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    timer.current = setTimeout(
      () => {
        onClose();
        then?.();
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
          fieldRef.current = element?.querySelector("input") ?? null;
        }}
      >
        <h2>New side chat</h2>
        <NameForm
          className="phone-name-form"
          label="New side chat"
          autoFocus={false}
          disabled={disabled || leaving}
          onSave={async (name) => {
            if (pending.current || timer.current !== undefined) return;
            pending.current = true;
            let made: boolean;
            try {
              made = await onCreate(name);
            } finally {
              pending.current = false;
            }
            if (made) close(onCreated);
          }}
          onCancel={() => close()}
        />
      </div>
    </div>,
    document.body,
  );
}
