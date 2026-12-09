/**
 * What the owner typed and hasn't sent, one draft per conversation (MIPI-129). In memory only, never in
 * `Platform.storage`: a draft can hold a pasted key or password. It survives switching bots, not a reload.
 */
export type Drafts = ReadonlyMap<number, string>;

export const NO_DRAFTS: Drafts = new Map();

export function withDraft(drafts: Drafts, conversationId: number, text: string): Drafts {
  if ((drafts.get(conversationId) ?? "") === text) return drafts;
  const next = new Map(drafts);
  if (text.length === 0) next.delete(conversationId);
  else next.set(conversationId, text);
  return next;
}

/** Messages that come back (a Stop withdrew them, a send failed) go above what is typed there, oldest first. */
export function withReturned(
  drafts: Drafts,
  conversationId: number,
  texts: readonly string[],
): Drafts {
  const typed = drafts.get(conversationId) ?? "";
  const parts = typed.trim().length === 0 ? texts : [...texts, typed];
  return parts.length === 0 ? drafts : withDraft(drafts, conversationId, parts.join("\n\n"));
}
