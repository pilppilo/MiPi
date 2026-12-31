# What the bench took from upstream

Chosen in MIPI-273. Read this on every `pnpm upgrade:pi`.

| Field         | `bench/verdict.ts`, `bench/test/verdict.node.ts`                                                                                                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upstream      | `earendil-works/pi`, `apps/roam/bench/compare/verdict.ts` and `apps/roam/bench/test/verdict.test.ts`                                                                                                                                                                        |
| Commit        | `6549fef836a13f6e9e8a073761c809616e5dd19a`                                                                                                                                                                                                                                  |
| License       | MIT, © 2026 Earendil Inc. (`LICENSES/pi.txt`)                                                                                                                                                                                                                               |
| Kept          | Comparing metric by metric through the pairs of rounds, and the verdicts for a metric that is new, gone or missing in some rounds                                                                                                                                           |
| Changed       | An interval over the pairs (`interval.ts`) replaces "4 of 5 rounds are worse", which calls a regression 19% of the time when nothing changed. Differences are absolute, never ratios. Budgets, cold rows and the text report are gone. A run is checked for validity first. |
| Why           | It is one pure file, and pairing with missing metrics is easy to get wrong                                                                                                                                                                                                  |
| Update policy | Never automatic. Take a change only when it fixes a bug the bench has                                                                                                                                                                                                       |
| Next review   | The next `pnpm upgrade:pi`, or 31 Mar 2027                                                                                                                                                                                                                                  |

## On each Pi upgrade

1. `pnpm bench verify`. If a control fails, fix the bench before reading any number.
2. `pnpm bench compare --base <commit before the upgrade>`.
3. Look at upstream's changes to the two paths above since the commit in the table.
4. Check that the chat's view still holds `pi.live` with `run` and `generation.message`: `turn.ts` reads the end of a turn and the first text from it.
