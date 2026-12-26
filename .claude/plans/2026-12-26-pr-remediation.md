# Remediation: shared git recipe

- Branch: `fix/git-sweep-all-branches` (reviewed at c698a3f)
- Scope: `workspace/skills/SHARED_GIT_QUERIES.md`, `workspace/skills/evening-journal.yaml`
- Review run: `.claude/reviews/review-and-fix-runs/run.gitsweep-1`
- Policy publication: `run.gitsweep-1-policy`, digest `1b35003e5db982251acc9d1ba506a8a650d4b30957313ccfc0b8e93e7a23eb29`,
  locator `/home/peterstorm/dev/claude-plugins/reclaw-git-sweep/.claude/reviews/review-and-fix-runs/run.gitsweep-1-policy`
- Surviving criticals: none. Refuted criticals: none. Repair groups: none (`not-required`).

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | xargs -d '\n' takes each branch name literally; confirmed with a quoted name. |
| silent-failure-hunter-1 | accepted | SINCE=$(...) || exit 1 in every block; an invalid date now exits 1. |
| silent-failure-hunter-2 | accepted | sha, since and per_page are passed with gh api -X GET -f, which URL-encodes them. |
| comment-analyzer-1 | accepted | Reworded: repos run one after another, xargs -P 8 runs inside the call. |
| comment-analyzer-2 | accepted | Output is now sorted by branch, so the heading is true. |
| comment-analyzer-3 | accepted | Fixed instead of documented: the commit query paginates. Page size 5 and 50 give identical output on reclaw; loom went from 429 to 506 commits for the week, partly from this. |
| comment-analyzer-4 | accepted | History sentence removed. |
| architecture-tech-lead-1 | deferred | Sound, but a new script with tests used by four skills is a separate change, larger than this recipe fix. Offered to the user. |
| architecture-tech-lead-2 | accepted | main/master is now credited first. On loom 492 of 506 commits belong to main. |
| architecture-tech-lead-3 | accepted | Same repair as silent-failure-hunter-1. |
| architecture-tech-lead-4 | accepted | Parenthetical removed; the shared file owns the time zone explanation. |

## Validation

The commands were extracted from the Markdown file and run as written against GitHub:

- `messages` and `counts` agree on fugue (165 commits); loom takes 24 s for 284 branches.
- Page size 5 and 50 give identical output on reclaw.
- An unset or invalid `CUTOFF` and a missing repo all exit non-zero.
- Branch names with `'`, `#` and `&` reach GitHub encoded.

## Round 2: Fix Review (`run.gitsweep-2-fixreview`)

One surviving critical, upheld by all three verifiers. No advisories, none refuted.

- `code-reviewer-1`, repaired: a locale-collated sort let `feat/x` and `feat/x-y` interleave, so
  `uniq -c` could print one branch on several rows. Root cause: the grouping relied on the locale's
  collation. Invariant: all lines of a branch are adjacent. Repair: `export LC_ALL=C` in the block.
- Evidence: with a stand-in `gh` under `en_US.UTF-8`, the old block prints `feat/mail-search` twice
  and the new one once. Real 14-day runs on reclaw and loom have one row per branch.
- Deviation: this repair was committed directly, not through a registered remediation. That needs an
  enrolled check with a report file, and reclaw has no Loom verification manifest. No automated test
  was added: the desktop, where tests run, was off.
