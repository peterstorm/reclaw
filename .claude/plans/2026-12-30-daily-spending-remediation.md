# Remediation: daily spending message

- Branch: `feat/daily-spending` (reviewed at 55cbc49)
- Scope: all of the branch, 17 files
- Review run: `.claude/reviews/review-and-fix-runs/daily-r1-review`
- Policy publication: locator `.claude/reviews/review-and-fix-runs/daily-r1-policy`, run `daily-r1-policy`, digest
  `f1b5f78bf33d43fc3c112c18c49b8969048d0f33999a4744559892e318ae1eed`
- Surviving criticals: none. Refuted criticals: none. Defect family: not required.

## Advisories

- `code-reviewer-1` accepted: Sound: a first read after 07:00 and the next sync share a message day. Only the rows of the first read itself are history now.
- `code-reviewer-2` accepted: Sound: ADR 0025 says whatever day it was booked. The daily message now reads all stored rows.
- `code-reviewer-3` accepted: Sound: the comparison now needs every account read on the day of the message.
- `code-reviewer-4` accepted: Sound: rows dated before the oldest day of the first read are history, whenever they are stored.
- `silent-failure-hunter-1` accepted: Same as code-reviewer-3.
- `silent-failure-hunter-2` accepted: Sound: the quiet answer now says when an account is behind.
- `pr-test-analyzer-1` accepted: Test added against the real ledger.
- `pr-test-analyzer-2` accepted: Test added, and the headline no longer says 0 kr on such a day.
- `pr-test-analyzer-3` accepted: Test added.
- `type-design-analyzer-1` accepted: Applied: news is selected from a booked-row type.
- `type-design-analyzer-2` accepted: Applied: the balances carry their day and the core compares it.
- `type-design-analyzer-3` accepted: Applied: the row parser checks the instant.
- `comment-analyzer-1` accepted: Corrected in the code, the skill, CONTEXT.md and ADR 0025.
- `comment-analyzer-2` accepted: Corrected in ADR 0025.
- `architecture-tech-lead-1` accepted: Applied: one coverage rule for both messages.
- `architecture-tech-lead-2` accepted: Applied: what the two messages share is in src/core/spending.ts.
- `architecture-tech-lead-3` accepted: Applied with type-design-analyzer-2. The day alone decides; coverage needs no second test.
- `architecture-tech-lead-4` accepted: Sound: rows are now stamped when the answer has come, right before they are stored.
- `code-simplifier-1` accepted: The earliest read per account is still needed for code-reviewer-1 and -4, but the second derived set is gone.
- `code-simplifier-2` accepted: Applied: one helper.
- `code-simplifier-3` accepted: Applied.
- `code-simplifier-4` accepted: Applied.

What the monthly summary and the daily message share moved from `src/core/spending-summary.ts` to the new
`src/core/spending.ts`, with its tests.

## Validation

`npx tsc --noEmit`, `npx biome check .`, `npx vitest run`, and the Change Gate with `--base HEAD`.
