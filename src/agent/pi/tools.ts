/**
 * Pi Durable's coding tools and the environment they run in, for the owner's computers only (MIPI-153; AGENTS.md, "No
 * default tools"). Never offered as they are: the computers extension wraps each one. `CodingTools` and
 * `createCodingTools`, which register them bare, are left out on purpose. See `durable.ts` for why this seam exists.
 */
export { ExecutionError, FileError } from "@earendil-works/pi-durable/env";

export type {
  BinaryReader,
  ExecutionEnv,
  FileErrorCode,
  FileInfo,
  LineScan,
  Result,
  ShellExecOptions,
  ShellExecResult,
  ShellOutputSkip,
} from "@earendil-works/pi-durable/env";

export {
  createBashTool,
  createEditTool,
  createPowerShellTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
