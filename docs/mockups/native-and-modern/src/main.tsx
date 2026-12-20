import "@fontsource-variable/inter";
import "@fontsource-variable/manrope";
import { createRoot } from "react-dom/client";
import { ChatSession } from "./ChatSession.tsx";
import "./styles.css";
import "./settings.css";
import { applyTheme } from "./theme.ts";
import { WIDE_LAYOUT } from "./marks.tsx";
import { startStyle } from "./style.ts";
import { startTouch } from "./touch.ts";
import "./native.css";
import "./modern.css";
import "./modern-wide.css";

applyTheme();
// The mockup opens on the newest design; the app itself would start on "mipi".
// On a PC only Modern is drawn here: MiPi there is the app as it is today.
startStyle("modern", matchMedia(WIDE_LAYOUT).matches);
createRoot(document.getElementById("root")!).render(<ChatSession sessionId="preview" />);
startTouch();
