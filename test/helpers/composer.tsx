import { type ComponentProps, useState } from "react";
import { Composer } from "../../src/client/Composer.tsx";

/** The message box with what the chat keeps for it: whether the owner is in it (MIPI-225). */
export function ChatComposer(
  props: Omit<ComponentProps<typeof Composer>, "typingHere" | "onTypingHere">,
) {
  const [typingHere, setTypingHere] = useState(false);
  return <Composer {...props} typingHere={typingHere} onTypingHere={setTypingHere} />;
}
