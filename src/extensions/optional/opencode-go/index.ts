/**
 * OpenCode Go's usage reader, live model list, request adapter and decision model. The extension has no Pi Durable part and its
 * provider registrations apply to the whole agent. Pi's own provider wiring stays in the model seam (`src/agent/pi/models.ts`, ledger L1).
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import { MODEL_PROVIDER } from "../../../agent/pi/models.ts";
import { goModelListSource } from "./models.ts";
import { GO_DECISION_MODEL } from "./decision.ts";
import { goLimit } from "./limit.ts";
import { goUsageSource } from "./usage.ts";
import { openCodeModelPayload } from "./request.ts";

export const opencodeGoExtension: MipiExtension = {
  name: "opencode-go",
  tier: "optional",
  providers: [
    {
      provider: MODEL_PROVIDER,
      usage: goUsageSource,
      models: goModelListSource,
      requestPayload: openCodeModelPayload,
      decision: GO_DECISION_MODEL,
      limit: { label: "OpenCode Go", parse: goLimit },
    },
  ],
};
