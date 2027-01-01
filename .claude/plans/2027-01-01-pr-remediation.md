# Remediation: /prs and /pr Telegram command for Merge Desk

- Branch: `feat/prs-command` (reviewed at `79aee0c`)
- Scope: the branch's 10 changed files: `src/core/merge-desk.ts`, `src/core/merge-desk.test.ts`,
  `src/infra/host-inputs.ts`, `src/main.ts`, `src/main.test.ts`, `src/orchestration/merge-desk.ts`,
  `src/orchestration/merge-desk.test.ts`, `src/orchestration/message-router.ts`,
  `src/orchestration/message-router.test.ts`, `workspace/CLAUDE.md`
- Review run: `.claude/reviews/review-and-fix-runs/run.XqBdr8OH07`, seven reviewers
- Policy publication: `run.prs-policy-1`, digest `0cfa3645e064cf524d43aceb3cb476d0922e8463f2099445b8de5501a8f90724`,
  locator `/home/peterstorm/dev/claude-plugins/reclaw-prs/.claude/reviews/review-and-fix-runs/run.prs-policy-1`
- Convergence (first round): `round 1: 0 surviving criticals, 16 advisories; continue: first round; advisory default: triage-on-merit`
- Surviving criticals: none. Declared Repair Groups: none, so the defect family is `not-required`.
- Refuted criticals: none; no reviewer reported a critical.
- Support paths (outside frozen review scope): `.claude/plans/2027-01-01-pr-remediation.md`,
  `src/infra/host-inputs.test.ts` (stub-binary test for `runMergeDeskList`).

## Accepted advisory fixes

- `code-reviewer-1`, `architecture-tech-lead-1`, `code-reviewer-2`, `code-simplifier-1` **accepted**:
  paginate the PR reply on line boundaries in the core, keeping the heading with the first PR lines, and send
  through `TelegramSender.sendChunkedMessage` so inter-chunk pacing stays in the Telegram adapter. Delete
  `sendPlain`.
- `silent-failure-hunter-1` **accepted**: a failed `merge-desk list` outcome is logged with its full `detail`
  before the truncated Telegram reply.
- `pr-test-analyzer-1` **accepted**: the multi-chunk test asserts the chunks concatenate to the formatted reply,
  each fits 4096 characters, the heading stays with the first lines, and PR lines stay intact.
- `pr-test-analyzer-2` **accepted**: add a stub-binary test for `runMergeDeskList` that checks the `list`
  argument and the success outcome.
- `pr-test-analyzer-3` **accepted**: restore the `console.error` spy in a `finally` block.
- `type-design-analyzer-1`, `architecture-tech-lead-2`, `code-simplifier-2` **accepted**:
  `parsePrsCommand` returns `Result<PrsCommand, { kind: 'unexpected-args' }> | null` from one anchored regex;
  delete `isPrsCommand` and the unreachable `not-prs-command` variant.
- `type-design-analyzer-2` **accepted**: type `MergeDeskDeps.chatIds` as `readonly TelegramUserId[]`; parse
  authorized ids once in the composition root and construct branded ids in tests.
- `comment-analyzer-1` **accepted**: the `handlePrs` comment names both `/prs` and `/pr`.
- `comment-analyzer-2` **accepted**: `workspace/CLAUDE.md` says each of the user's open pull requests and what it
  waits for.
- `architecture-tech-lead-3` **accepted**: bootstrap forwards `runMergeDeskListFn` to
  `createHostInputResolver`, with a test through the scheduled-handler resolver seam.

## Dismissed advisory

- `code-reviewer-3` **dismissed**: `.claude/linter/rules/config.json` explicitly allows `src/orchestration/` to
  import `src/infra/` ("reclaw convention: orchestration may import infra adapters directly"), and every existing
  desk (`power-desk`, `tmux-desk`, `fugue-reviews`) imports `TelegramSender` from `infra/telegram-send.js`.
  The repository's own boundary configuration overrides the generic language-rule layout.

## Validation

- `bun run build` (`tsc --noEmit`)
- `bun run test` (`vitest run`)
- `bun run lint` (`biome check .`)
- `bun --cwd=/ /home/peterstorm/dev/claude-plugins/loom/engine/src/cli.ts helper change-check --base HEAD`
- `bun --cwd=/ /home/peterstorm/dev/claude-plugins/loom/engine/src/cli.ts helper branch-review`

## Found while validating

The first Change Gate lint run reported `createAgentRunners` in `src/main.ts` at 54 lines (max 50) in the
touched file; its startup logging moved to `logAgentStartup`. A removed index update in the pagination
loop hung a mutation runner, so `formatPrsReplies` now iterates the newline-terminated line matches directly.
The full suite passed 5715 tests; the two
`tesseract-text-reader.test.ts` integration tests timed out under parallel load and passed alone in 4.8s
(real ffmpeg/tesseract from nix, untouched by this branch).
