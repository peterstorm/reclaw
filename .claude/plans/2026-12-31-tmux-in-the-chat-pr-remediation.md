# tmux in the chat: remediation of the first review

- Branch: `feat/tmux-in-the-chat`. Review: `.claude/reviews/review-and-fix-runs/run.tmux-r1` (all, 18 files, 7 reviewers).
- Policy: `run.tmux-p1`. No critical was refuted.

## Criticals (DECLARED)

- `group.shell-mode`: code-reviewer-1, type-design-analyzer-1, architecture-tech-lead-2. Repaired.
  - Root cause: `!` counted as a prompt sign, so a box in shell mode was read as an empty one.
  - Invariant: a box in shell mode is a state of its own, and nothing is typed into it; no text that begins with `!` is typed.
  - Siblings: `src/core/tmux-pane.ts` (`refusalOf`, `parseTypedText`), repaired with it.
- `group.second-enter`: architecture-tech-lead-1. Repaired.
  - Root cause: “not seen to be gone” counted as “still there”.
  - Invariant: Enter is pressed only when the box was last seen to hold the text that was pasted.
  - Siblings: `src/core/tmux-pane.ts` (`holds`), repaired with it.
- Check for both: `project:tests`. Historical RED: the new tests in `tmux-screen.test.ts` and `tmux-desk.test.ts` fail against the reviewed code.

## Beside the findings

agy turned out to be signed in, so its real screens were recorded. A fresh agy was refused, and one at work was taken for one that asks.
Both are fixed in its profile, with its screens as tests.

## Advisories

- code-reviewer-2: accepted. What was seen after Enter has four outcomes now: gone, still this text, something else, or not seen. Only the second gets another Enter.
- silent-failure-hunter-1: accepted. What was seen after Enter has four outcomes now: gone, still this text, something else, or not seen. Only the second gets another Enter.
- silent-failure-hunter-2: accepted. Only a missing or a left socket counts as no server. Any other reason is told as tmux gives it.
- silent-failure-hunter-3: accepted. Every failure of tmux is logged with what was tried and the pane.
- silent-failure-hunter-4: accepted. A press that breaks is logged and answered with a toast.
- silent-failure-hunter-5: accepted. The desk sends an answer about a pane itself, so the adapter never logs one.
- pr-test-analyzer-1: accepted. A test with a real tmux pastes two lines into a program that asks for marked pastes.
- pr-test-analyzer-2: accepted. A test has an agent that draws five looks late.
- pr-test-analyzer-3: accepted. What was seen after Enter has four outcomes now: gone, still this text, something else, or not seen. Only the second gets another Enter. A test covers it.
- pr-test-analyzer-4: accepted. Tests read real screens of pi and agy through `seePane`.
- type-design-analyzer-2: accepted. `paste` takes a `TypedText`, which only `parseTypedText` makes.
- type-design-analyzer-3: accepted. The comment, the glossary and the ADR say that the agent is not part of the name. tmux gives no process of the program that runs.
- comment-analyzer-1: accepted. What was seen after Enter has four outcomes now: gone, still this text, something else, or not seen. Only the second gets another Enter.
- comment-analyzer-2: accepted. Reworded, in the glossary and the ADR too.
- comment-analyzer-3: accepted. Reworded, in the ADR too.
- comment-analyzer-4: accepted. Reworded.
- comment-analyzer-5: accepted. tmux replaces control characters in every such field, and a test has a directory with a tab and a line break.
- comment-analyzer-6: accepted. Reworded.
- comment-analyzer-7: accepted. Reworded.
- architecture-tech-lead-3: accepted. Each agent has one profile in `tmux-screen.ts`. The one of agy was made from its real screens.
- code-simplifier-1: accepted. `isTmuxCommand` is the only rule.
- code-simplifier-2: accepted. One list of desks.
- code-simplifier-3: accepted. `onOneLine`.
- code-simplifier-4: accepted. `socketIn`.
- code-simplifier-5: accepted. Removed.

## Validation

`bunx tsc --noEmit`, `bunx biome check .`, `bunx vitest run`, Change Gate with `--fix`; end to end against Claude, pi and agy in a private tmux server.
