/**
 * Why something on the owner's computer wasn't done (MIPI-153), in MiPi's own words: the `computer_*` tools and the coding tools'
 * environment say the same. The PC's error messages are never repeated; only their codes are read.
 */
import { ReadRefused } from "./files.ts";
import { ComputerOffline, ComputersOff } from "./relay.ts";
import { PiEnvError, SessionLost } from "./session.ts";

export const COMPUTERS_PAUSED =
  "Computers is turned off. The owner can turn it on in Settings → Computers.";

const REASONS: Readonly<Record<string, string>> = {
  ENOENT: "there is no such file or folder",
  ENOTDIR: "that is not a folder",
  EISDIR: "that is a folder, not a file",
  ERR_FS_EISDIR: "that is a folder, not a file",
  EACCES: "the computer's permissions don't allow it",
  EPERM: "the computer's permissions don't allow it",
  ELOOP: "that is a link, and MiPi doesn't follow it",
  SYMLINK: "that is a link, and MiPi doesn't follow it",
  NOT_REGULAR: "that is not a regular file",
  timeout: "the computer took too long",
  aborted: "it was stopped",
  shell_unavailable:
    "the computer has no bash to run it with (on Windows it comes with Git for Windows)",
  spawn_error: "the command could not be started",
};

/** The reason, as a sentence after "Not done: "; undefined for an error that isn't the PC's, the relay's or a rule's. */
export function failureReason(error: unknown, computerName: string): string | undefined {
  if (error instanceof ReadRefused) return error.message;
  if (error instanceof ComputersOff) return COMPUTERS_PAUSED;
  if (error instanceof ComputerOffline || error instanceof SessionLost) {
    return `${computerName} is offline or didn't answer (${error.message}). It may be asleep, off or disconnected.`;
  }
  if (error instanceof PiEnvError) {
    return `${REASONS[error.code] ?? `the computer refused it (${error.code})`}.`;
  }
  return undefined;
}
