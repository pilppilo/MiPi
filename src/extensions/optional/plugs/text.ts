/** A plug tool's answer as plain text. */
import type { ToolExecutionResult } from "../../../agent/pi/durable.ts";

export const toolText = (text: string, isError = false): ToolExecutionResult => ({
  output: [{ type: "text", text }],
  ...(isError ? { isError } : {}),
});
