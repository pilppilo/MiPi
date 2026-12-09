import type { SessionHolds } from "../protocol.ts";
import { holdNotices } from "./usage.ts";

/** What holds MiPi now. Drawn in both places; the layout shows one, and the other is `display: none`. */
export function HoldAlerts({
  holds,
  place,
}: {
  readonly holds: SessionHolds | undefined;
  readonly place: "sidebar" | "chat";
}) {
  return holdNotices(holds).map(({ key, text }) => (
    <p key={key} className={`hold-alert hold-alert--${place}`} role="status">
      {text}
    </p>
  ));
}
