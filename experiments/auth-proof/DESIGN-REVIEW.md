# Owner sign-in: final design review (MDIST-34)

January 2, 2027 (UTC). For the owner's approval before MDIST-8 starts. Details and commands are in the [README](README.md).

**Recommendation: approve the design and start MDIST-8.** No design decision is blocked, so no further Cloudflare run is needed. The open items below are requirements for MDIST-8 or checks before release.

## The design

| Part                     | Choice                                                                                                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in                  | Better Auth in a Durable Object of its own, `OwnerAuth`, in MiPi's own Worker                                                                                        |
| Password hash            | In a second new object, `Hasher`, which stores nothing (MDIST-39). OWASP's 32 MiB scrypt profile. **Preferred by the owner; its speed benchmark stays inconclusive** |
| First setup and recovery | One ownership check: the browser that asked, plus a value saved in the hosting account (MDIST-37). No recovery codes                                                 |
| Ways in                  | Passkey, password, or both. Setup encourages a second one                                                                                                            |
| Sessions                 | Checked when a chat connects, with every message it sends, and before private updates go out to it. Ending a session closes its chats with `4401`                    |
| Cloudflare Access        | Optional, in front. It only takes away: the owner needs both                                                                                                         |
| Vault                    | Separate. Neither sign-in nor a reset unlocks it                                                                                                                     |

## Evidence

| Question                                                            | Result                                                                                                                         | Where it ran                         |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| Does the owner survive restoring a backup?                          | Yes in an object of its own. In the agent's object a restore erases the owner                                                  | Local, real `MipiAgent`              |
| Can a stranger claim a new installation?                            | No. Only the browser that asked, once, within an hour, after the value is saved                                                | Local; rollout also on Cloudflare    |
| Does setup work with only a passkey or only a password?             | Yes, both, also through a crash and with two attempts at once                                                                  | Local (password-only is new here)    |
| Does a reset end everything old and keep the data?                  | Yes: passkeys, password, sessions and chats end together. Chats, bots and settings stay                                        | Local; session refusal on Cloudflare |
| Can a flood from strangers block a reset?                           | No, with a passkey or with a password                                                                                          | Local                                |
| Does a failing hasher let anyone in?                                | No, at sign-in, at setup and when a password is set                                                                            | Local                                |
| Does the OWASP hash run on the Free plan?                           | Yes, 30 of 30 in an object                                                                                                     | Cloudflare                           |
| Does chat stay fast with the hash apart?                            | **Inconclusive.** All four pooled comparisons were inside the limits, but one round had overlap in 7 of 20 turns and needed 10 | Cloudflare                           |
| Does it with sign-in and hash in one object, checked every message? | No: about 1.9 seconds during a volley                                                                                          | Cloudflare, two runs                 |
| Does a signed-out chat stop sending commands?                       | Yes, when every message is checked, also while closing fails                                                                   | Local and Cloudflare                 |
| Does it stop receiving updates while closing fails?                 | **No, in every layout tested.** It went on for about 7 seconds                                                                 | Local and Cloudflare                 |
| Does Access work alongside?                                         | Yes, with logins signed by the tests                                                                                           | Local                                |

The passkeys are simulated throughout. "Cloudflare" means disposable test accounts, whose Workers are deleted.

### Found in this review, and fixed in the experiment

1. **The reset flow never used the separate hasher.** It ignored the setting and hashed in the sign-in object, with Better Auth's weaker default. So the earlier "86 of 86 with the hash apart" didn't show isolation for that flow. The speed measurements are not affected: they used the other sign-in flow. It now uses the configured hash, and tests fail if it doesn't.
2. **First setup with only a password wasn't built behind the ownership check.** It answered 404. It now takes the same proof as a passkey, and so does a reset to a password.

## What can't be undone

MDIST-8 adds two Durable Object classes to `exports` in `wrangler.jsonc`, in the top-level block and in the staging block, which replaces it. Both use SQLite storage, `Hasher` too although it stores nothing: new classes, and the Free plan, allow no other.

| Class       | Stores                                                               | If it is deleted later                                            |
| ----------- | -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `OwnerAuth` | The owner, passkeys, password hash, sessions, limits and reset state | Sign-in is lost for good. The owner sets it up again with a reset |
| `Hasher`    | Nothing                                                              | Nothing is lost                                                   |

- **The step is the first deploy, not the merge.** Before a deploy, the code can be reverted. Nothing deploys from `mdist`, and `mdist` never goes back into `main`, so the owner's own staging and production are not touched.
- **After it, that installation can't roll back to a version from before the classes.** [Cloudflare refuses it](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings). Redeploying an older release is no way around it: its configuration doesn't list the classes. Problems are fixed with a newer version. The new classes need a real deploy, not a gradual one.
- **Deleting a class deletes its data at once,** with [no trash](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/#delete-a-durable-object-class). Leaving a class out of `exports` by mistake must never ship.
- **Keep the names.** Renaming a class takes several deploys. The name of the one object in `OwnerAuth`, `owner`, has no rename at all. `Hasher` keeps nothing, so only its class is permanent and the name of its object can change at any time.
- **Backups of the agent don't contain the owner.** That is intended: a restore never brings an owner along or signs one out.
- **Never offer a point-in-time restore of `OwnerAuth`.** It would bring back ended sessions and used values.

## Remaining risks

| Risk                                                                                | Answer                                                                                                             |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Chat may still slow down during password floods: Cloudflare doesn't promise threads | Accept. Limits before the hash bound it. Look again only if it is noticed in use                                   |
| Strangers can use up the password limits or keep the one check busy                 | Accept. A passkey and a reset still work. An owner with only a password has just the reset, so setup should say so |
| Whoever controls the Cloudflare account can reset the owner                         | Accepted on MDIST-37. Until MDIST-29 the Vault key is in that account too                                          |
| A scammer gets the owner to paste their value                                       | Reduced by the warning, the hour and the notices. Not removed                                                      |
| Without Telegram or push, a locked-out owner isn't told of a reset                  | MDIST-8 offers a channel at setup and says so when there is none                                                   |
| A lost Cloudflare login can't be recovered by MiPi                                  | Accepted. Setup says so                                                                                            |

## What MDIST-8 must prove before its merge

1. **Updates to a signed-out chat stop, also while closing fails.** The agent asks `OwnerAuth` whether a session still counts before private updates go out, and sends nothing when it can't confirm. Cover every path that sends, not only chat text. Test that a signed-in chat still gets them. Not built or measured yet.
   - **Asking before every update may not fit the Free plan.** A streamed answer is many updates. Free allows [1,000 calls to Cloudflare's own services](https://developers.cloudflare.com/workers/platform/limits/#subrequests) in one invocation, and each call also counts toward [100,000 object requests a day](https://developers.cloudflare.com/durable-objects/platform/pricing/).
   - **Proposed: one answer counts for at most 1 second,** for each session. Updates in that second don't ask again. A minute of streaming then costs at most about 60 calls for each open session.
   - **What that allows:** if closing a chat fails, it can get up to 1 second of updates after signing out, where the lab saw about 7. When closing works, none. This is looser than the "no updates at all" that MDIST-8 asks for today, so it is part of this approval.
   - Count the calls in a long streamed answer, with two chats open.
2. **Messages from a signed-out chat are dropped in `MipiAgent`,** with the session kept on the socket, also after hibernation.
3. **The ownership check of `reset.mjs` is used for every setup,** not the fixed installer secret of `owner.mjs`. The address comes from the installation's settings.
4. **The stored limits are set to real values and tested before the hash.** Don't rely on the one-at-a-time check alone: it refused nobody on Cloudflare unless the hash was apart.
5. **The signing secret needs no setup step:** `OwnerAuth` makes and keeps its own. Not tested in the experiment.
6. **Access and admin routes are decided one by one,** as listed in the README. The command-line reset points to the dashboard when Access is on.
7. **The dry-run deploy shows both classes added and `MipiAgent` unchanged,** in each block.
8. **A hasher that hangs doesn't stop sign-in.** After the 10-second limit the old call goes on in the same object. The lab shows that one that only waits doesn't hold up the next password. One that keeps the thread busy wasn't tested: move to an object with another name after a timeout.
9. **What MiPi reads and writes in Better Auth's tables is pinned by a test** that fails on an upgrade: the rows that a password-only setup writes, and the field that the cleanup of challenges reads. Use Better Auth's own functions where they fit in the one transaction.
10. **The last way in can't be removed,** whichever it is. The lab only protects the last passkey, even when there is a password.
11. **No email is asked for.** There is one owner and nothing is mailed. Better Auth's required address is a fixed one that the page doesn't show.

Node's functions, which Better Auth and the hash need, are already on: [the default since compatibility date 2026-08-04](https://developers.cloudflare.com/changelog/post/2026-08-04-nodejs-compat-default/), and MiPi's is 2026-09-23.

## Before release, by hand

These don't change the design, so they don't hold up the start of MDIST-8.

- A first setup and a reset through the Cloudflare dashboard, with a real browser and a physical passkey, by a newcomer
- The command-line reset with real Wrangler and a real browser
- A real Access login and the paths that bypass it
- A bookmark restore of the agent on Cloudflare, with the owner still signed in after it
- The desktop app and headless setup stay with MDIST-12 and aren't built

## Approval

Approving means: this design, the two permanent classes `OwnerAuth` and `Hasher`, the 1-second limit for updates to a signed-out chat, the accepted risks above, and the start of MDIST-8. It allows no deploy.
