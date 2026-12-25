/** A PC's approval card (MIPI-153, MIPI-228), read from the text the computers extension writes. */

/** The computers' own code for "no time allowed yet" (`session-grant.ts`). */
export const COMPUTER_GRANT = "no-grant";

/**
 * The computers' reason, with its folders taken out for a row of their own. Every word is still shown: one that doesn't
 * read this way stays whole in the warning.
 */
export function computerReason(reason: string): {
  readonly folders: string | undefined;
  readonly risk: string;
} {
  const [, before, folders, after] =
    /^(.*?)Folders: (.*)\. (This chat won't ask again .*)$/s.exec(reason) ?? [];
  return folders === undefined
    ? { folders: undefined, risk: reason }
    : { folders, risk: `${before}${after}` };
}
