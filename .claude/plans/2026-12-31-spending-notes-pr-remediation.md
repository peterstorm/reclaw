# Spending notes: review remediation

- **Branch:** `feat/spending-notes`
- **Scope:** the 22 files of the branch against `origin/main` (review run `spending-notes-r1`, 7 reviewers, 3 verifiers)
- **Review run:** `.claude/reviews/review-and-fix-runs/spending-notes-r1`
- **Policy publication:** run `spending-notes-p1`, `dispositionDigest` `42b51d35ed2c1feb86e7e12044ff3bff8b4252233774f276b5938575f9970a5e`
- **Counts:** 46 findings, 4 critical (all upheld), 0 refuted, 42 advisories

## Surviving criticals (DECLARED)

| Finding | Status | Group |
|---|---|---|
| `silent-failure-hunter-1` | repaired | `group.period-coverage` |
| `silent-failure-hunter-2` | repaired | `group.period-coverage` |
| `type-design-analyzer-1` | repaired | `group.period-coverage` |
| `architecture-tech-lead-1` | repaired | `group.period-coverage` |

### `group.period-coverage` (DECLARED)

- **Root cause:** each table of the overview decided for itself whether a week or a month is whole, and none of them looked
  at how far the accounts were read or whether one was lost.
- **Invariant:** every row and column of the overview that sums a period is marked by `coverageOf`, and a week that is not
  whole has no "left of the budget".
- **Decision:** the period an account was lost in is marked. Later periods are of the accounts that are left; the overview
  names the lost account at its top from then on.
- **Siblings:** `src/core/week-figures.ts` repaired (new home of the week rule); `src/core/spending.ts` repaired
  (`coverageOf`); `src/core/month-figures.ts` not affected: its own flags were right and the month note shows them;
  `src/core/daily-spending.ts` and `src/core/food-week.ts` not affected: they already ask `covers`.
- **Check:** `project:tests`
- **Historical RED:** "marks what was not read to its end" and "marks the week and the month an account was lost in" in
  `src/core/spending-notes.test.ts` fail on the reviewed code, which shows `1,000 kr` left for the week of 25 January.

## Advisories

- `code-reviewer-1` — **accepted**: Same root cause as the criticals: weeks are marked by coverageOf and give no remainder when days are missing.
- `code-reviewer-2` — **accepted**: Same root cause as the criticals: months are marked by coverageOf.
- `code-reviewer-3` — **accepted**: moneyLeft gets the known accounts, so one without a balance leaves no sum.
- `code-reviewer-4` — **accepted**: A lost account now counts up to its last read; earlier days keep their sum.
- `code-reviewer-5` — **accepted**: A sum that is not of the last day of the month is shown with its day.
- `code-reviewer-6` — **accepted**: plainText also escapes `:`, `@` and `www.`, so a bare address is not made a link.
- `silent-failure-hunter-3` — **accepted**: The overview names a lost account at the top, and past days keep its money.
- `silent-failure-hunter-4` — **accepted**: moneyLeft gets the known accounts, so one without a balance leaves no sum.
- `silent-failure-hunter-5` — **accepted**: A sum that is not of the last day of the month is shown with its day.
- `silent-failure-hunter-6` — **accepted**: Bills are counted from the day of the balance they are taken off.
- `silent-failure-hunter-7` — **accepted**: Bills in another currency are counted and named.
- `silent-failure-hunter-8` — **accepted**: The temporary file is removed when it cannot be put in place.
- `pr-test-analyzer-1` — **accepted**: Test of the real ledger with two accounts, two balance types and two days.
- `pr-test-analyzer-2` — **accepted**: Test with an incoming and a past-dated pending row.
- `pr-test-analyzer-3` — **accepted**: Test that a pending row is in no day and no week.
- `pr-test-analyzer-4` — **accepted**: Tests for the unfinished past month, the lost account and the account never read.
- `pr-test-analyzer-5` — **accepted**: Test of a month without a balance after one that has it.
- `pr-test-analyzer-6` — **accepted**: Test of both empty states.
- `pr-test-analyzer-7` — **accepted**: Tests of the limits for payees, products, weeks and months.
- `pr-test-analyzer-8` — **accepted**: The property now compares every row of sums in every note.
- `type-design-analyzer-2` — **accepted**: moneyLeft gets the known accounts instead of inferring them from the rows.
- `type-design-analyzer-3` — **accepted**: startsOn is an IsoDate, and firstDayOf parses it.
- `comment-analyzer-1` — **accepted**: The definition says that the reservation is already off the available balance.
- `comment-analyzer-2` — **accepted**: The behavior now does what the ADR says, and the ADR names the one check.
- `comment-analyzer-3` — **accepted**: Header and ADR say that a refund to the bank account counts as money that came in.
- `comment-analyzer-4` — **accepted**: plainText now escapes what makes a bare address a link, so the ADR holds.
- `comment-analyzer-5` — **accepted**: The ADR says what the ledger kept and what the messages already gave to chat.
- `comment-analyzer-6` — **accepted**: The comment says which days an account belongs to.
- `comment-analyzer-7` — **accepted**: The comment names a missing note and a vault that cannot be written.
- `comment-analyzer-8` — **accepted**: The skill's comment says when it is not silent.
- `comment-analyzer-9` — **accepted**: The header names all users of the module and the balances.
- `architecture-tech-lead-2` — **accepted**: moneyLeft gets the known accounts instead of inferring them from the rows.
- `architecture-tech-lead-3` — **accepted**: The core gets all balances and each account's last read, and decides itself.
- `architecture-tech-lead-4` — **accepted**: week-figures.ts holds the figures of a week; the notes only render them.
- `code-simplifier-1` — **accepted**: behindLines is shared from spending.ts.
- `code-simplifier-2` — **accepted**: gapSentences in month-figures.ts is shared by the message and the note.
- `code-simplifier-3` — **accepted**: spentOn is used.
- `code-simplifier-4` — **accepted**: within is generic and used for receipts and weeks.
- `code-simplifier-5` — **accepted**: payeeAmount is shared by both tables.
- `code-simplifier-6` — **accepted**: monthName moved to spending.ts.
- `code-simplifier-7` — **accepted**: The headers of the category table carry the same marks as the month table.
- `code-simplifier-8` — **accepted**: Same root cause as the criticals: months are marked by coverageOf.

## Refuted findings

None.

## Validation

`npx tsc --noEmit`, `npx biome check .`, `npx vitest run`, `loom helper change-check --base HEAD --fix`.
