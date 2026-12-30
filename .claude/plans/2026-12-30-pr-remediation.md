# Remediation: bank sync

- Branch: `feat/bank-sync` (reviewed at 0cdd693)
- Scope: the whole branch, 15 files
- Review run: `.claude/reviews/review-and-fix-runs/bank-r1-review`
- Policy publication: `bank-r1-policy`, digest `520e2d56c1ed75ba4bc76bfc30f31ac5573e6b65582db3b71ba3ccd1f4bf8cc5`,
  locator `/home/peterstorm/dev/claude-plugins/reclaw-bank/.claude/reviews/review-and-fix-runs/bank-r1-policy`
- Refuted criticals: none. The panel upheld all four, three votes each.

## Surviving criticals (all repaired)

**Group `history-reaches-ledger`**: `code-reviewer-1`, `silent-failure-hunter-1`, `architecture-tech-lead-1`

- DECLARED root cause: a sync stored nothing until its last request had succeeded, while the bank offers
  the first answer only once.
- DECLARED invariant: booked rows of a history answer are in the ledger before the next request is sent.
- Siblings: the dated read has the same shape and is safe, because the next sync asks for the same days again.
- Check: `src/orchestration/bank-sync.test.ts`, "keeps the history it read when the since / balances call after it fails".
- Historical RED: observed. With only `saveHistory` undone, both tests fail; with only the ledger lookup of the warning
  undone, the test of the group below fails.

**Group `warning-survives-retry`**: `silent-failure-hunter-2`

- DECLARED root cause: the warning lived only in the result of one attempt, and only the last attempt
  reaches the user.
- DECLARED invariant: every attempt of a day reports the rows found unreadable that day.
- Siblings: consent reminders are computed from the stored consent in every attempt, so they were not affected.
- Check: `src/orchestration/bank-sync.test.ts`, "repeats the warning about a missing row until the run that reaches the user".

## Advisories

36 accepted, 1 deferred. The reasons are in the policy publication.

- Withholding: a credit of 0.00 no longer shows its words (`code-reviewer-3`, `pr-test-analyzer-4`, `type-design-analyzer-1`).
- Stale rows: an account without cover loses its pending rows, and a sync names it (`code-reviewer-2`, `silent-failure-hunter-3`).
- Types: typed link and amount errors, one union for an account's history, a key free text cannot imitate,
  real calendar days, a reversed period refused (`code-reviewer-5`, `type-design-analyzer-2`, `-5`, `-6`, `code-simplifier-3`).
- Structure: fetch plan, read-today rule and the transactions output are pure core functions; one `saveSync` ends a
  sync; the skill closes the ledger (`type-design-analyzer-3`, `-4`, `architecture-tech-lead-2`, `-3`, `-4`, `-6`,
  `code-simplifier-1`, `-2`).
- Tests: `pr-test-analyzer-1` to `-9`. Comments and ADR: `comment-analyzer-1` to `-9`. `code-reviewer-4` is the second group above.
- Deferred, `architecture-tech-lead-5`: a command that parses stored history answers again. The rows it would recover now
  reach the ledger directly, and a replay after a parsing mistake must also remove wrong rows, which depends on the mistake.

`iso-date.ts` is the date type of `mail-search.ts`, moved so that both use one.

## Deviation

The registered remediation was not used. It installs a critical repair only through a check enrolled in
`.loom/verification-manifest.json`, and this repository has none.

## Validation

`npx tsc --noEmit`, `npx biome check .`, `npx vitest run` (two shards), `npx knip`, the Change Gate with `--fix`,
and the read-only commands of `scripts/bank.ts` on the real ledger. The gate passed lint and typecheck; its test, mutation
and fix-proof steps are not owed without a manifest, so each repair was undone by hand to see its tests fail.
