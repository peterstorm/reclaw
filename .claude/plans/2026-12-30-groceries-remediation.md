# Remediation: spending summary and grocery receipts

- Branch: `feat/coop-receipts` (reviewed at 74868cb)
- Scope: all that was merged or built after the bank sync review: PR #36, PR #37 and the Coop reader, 50 files
- Review run: `.claude/reviews/review-and-fix-runs/groceries-r1-review`
- Policy publication: `groceries-r1-policy`, digest `95f216c7c342c27d65b360e09e9953737fc977dacf1422dcf98f3d15c239bac6`
- Refuted criticals: none. The panel upheld both, three votes each. They are one bug, found twice.

## Surviving criticals (repaired)

**Group `covered-accounts-decide`**: `code-reviewer-1`, `architecture-tech-lead-1`

- DECLARED root cause: the day by which the accounts were read was taken over every account in the ledger, also one
  that the bank access no longer covers and that is never read again.
- DECLARED invariant: only accounts that can be read decide whether a month is complete, and a weekly rate is only
  given over days that were read.
- Siblings: `src/core/spending-summary.ts` divided by one day when the last read was before the month, whatever the
  account. Repaired: no rate then.
- A month in which an account was lost is not compared, and the message says from which day it is missing.
- Check: `project:tests`; the tests are in `src/orchestration/bank-summary.test.ts` ("is not held back by an account that
  the consent no longer covers") and `src/core/spending-summary.test.ts` ("gives no weekly rate").
- Historical RED: DECLARED. The review traced it; the Change Gate runs the changed tests against the old code.

## Advisories

- `code-reviewer-2` accepted: Sound: the list was in the order of money. Now sorted by visits, with a test.
- `silent-failure-hunter-1` accepted: Sound: a month that was never read looked empty. The warnings now come with that message too.
- `silent-failure-hunter-2` accepted: Sound. The report now comes from the ledger on the day the login ended, so a retry repeats it.
- `silent-failure-hunter-3` accepted: Sound: a vanished login cookie is now an ended login.
- `silent-failure-hunter-4` accepted: Sound: Netto receipts are read once. None of the 28 real ones is without lines, so the check costs nothing.
- `pr-test-analyzer-1` accepted: Test added for 400 and 401 with another error.
- `pr-test-analyzer-2` accepted: Test added for a 400 with another error.
- `pr-test-analyzer-3` accepted: Tests added for a sum above the total, on both sides of the limit.
- `pr-test-analyzer-4` accepted: Deposit row with a plus sign added to the test.
- `pr-test-analyzer-5` accepted: Test added: a crashed sync gives its place back.
- `pr-test-analyzer-6` accepted: Test added: a failed replacement keeps the first version whole.
- `pr-test-analyzer-7` accepted: The login test now checks the redirect option of every request.
- `type-design-analyzer-1` accepted: Branded: only the note's parser makes rules. The hand-built list in a test is gone.
- `type-design-analyzer-2` accepted: Branded: only parseMonth and monthBefore make a month.
- `type-design-analyzer-3` accepted: Typed as IsoDate, and localDate returns one.
- `type-design-analyzer-4` accepted: The gateway refuses a session without the login cookie, before a request and after an answer.
- `comment-analyzer-1` accepted: Corrected.
- `comment-analyzer-2` accepted: Corrected for Coop and for a Netto line without ean.
- `comment-analyzer-3` accepted: Corrected.
- `comment-analyzer-4` accepted: Corrected.
- `comment-analyzer-5` accepted: Corrected.
- `comment-analyzer-6` accepted: Corrected.
- `comment-analyzer-7` accepted: Corrected.
- `comment-analyzer-8` accepted: Corrected.
- `comment-analyzer-9` accepted: Corrected.
- `comment-analyzer-10` accepted: ADR 0021 now says which gaps the message names.
- `architecture-tech-lead-2` accepted: Same cause as silent-failure-hunter-2, repaired from stored state.
- `architecture-tech-lead-3` accepted: Login and sync now share one place to wait for (logInAndSync).
- `architecture-tech-lead-4` deferred: A list entry that does not fit means the store changed its list. The daily run reports it, nothing is lost since the stores keep the receipts for months, and the paging of nemlig counts entries, so skipping some could end the list early. ADR 0024 now says this.
- `architecture-tech-lead-5` accepted: One paced fetch in stores.ts; the pauses in the orchestrator and in Coop's list are gone.
- `code-simplifier-1` accepted: Applied.
- `code-simplifier-2` accepted: Applied.
- `code-simplifier-3` accepted: Applied.
- `code-simplifier-4` accepted: Applied.
- `code-simplifier-5` accepted: Applied.
- `code-simplifier-6` accepted: Applied.
- `code-simplifier-7` accepted: Applied.
- `code-simplifier-8` accepted: Same as comment-analyzer-1.

## Validation

`npx tsc --noEmit`, `npx biome check .`, `npx vitest run`, and the Change Gate with `--base HEAD --fix`.
New in the repository: `.loom/verification-manifest.json`, which names `vitest run` as the check for a repair.
