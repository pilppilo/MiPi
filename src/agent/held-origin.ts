/** Request ids of the inputs that tell a bot what came of a yes the owner gave with a button (`held-actions.ts`). */
export const HELD_ORIGIN = {
  prefix: "yes",
  source: "held-action",
  automated: false,
  // The owner's yes, but not their words: like a sign-in's return, never the owner typing.
  authority: "owner-automated",
} as const;
