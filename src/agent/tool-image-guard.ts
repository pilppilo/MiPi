import { defineExtension, hook, ToolTask } from "./pi/durable.ts";
import { TOOL_IMAGE_NOTICE, type ToolImages } from "./tool-images.ts";

const OMISSION = {
  type: "text",
  text: "Tool images were left out because they could not be verified.",
} as const;

export function toolImageGuardExtension(
  images: ToolImages,
  untrustedTools: () => ReadonlySet<string>,
) {
  return defineExtension({
    name: "tool-image-guard",
    hooks: [
      hook(ToolTask, {
        // pi-ledger L24. A thrown afterTool hook leaves the previous result in place.
        afterTool(call, result, api) {
          try {
            const parts = (result.output ?? []).filter((part) => part.type === "image");
            if (!parts.length) {
              images.release(api.taskId);
              return;
            }
            const notice = result.output?.[0];
            if (
              call.parent === undefined &&
              images.accepts(api.taskId, parts) &&
              (!untrustedTools().has(call.name) ||
                (notice?.type === "text" && notice.text === TOOL_IMAGE_NOTICE))
            )
              return;
            images.release(api.taskId);
            return {
              output: [...(result.output ?? []).filter((part) => part.type === "text"), OMISSION],
              isError: result.isError === true,
            };
          } catch {
            images.release(api.taskId);
            return { output: [OMISSION], isError: true };
          }
        },
      }),
    ],
  });
}
