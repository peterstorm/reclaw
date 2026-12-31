# Agents at work ask nothing: what became of the review

Branch `fix/busy-agents`, the whole change. Review `run.busy-r1`: 4 reviewers, no critical finding, 9 advisories, all accepted. Decisions: `run.busy-p1`.

- code-reviewer-1: accepted. doingOf in tmux-screen.ts says what an agent is at, for the overview and for the notices.
- code-reviewer-2: accepted. The same function: one that asks waits for the user, whatever still runs.
- code-reviewer-3: accepted. What still runs counts only under an answer that can be seen. A message of the user below that line hides it.
- silent-failure-hunter-1: accepted. Only pi's edge that says it works counts, as an input of its own kind, 'covered'. Any other screen without a box is a menu, as before.
- pr-test-analyzer-1: accepted. The overview of that screen is in a test.
- pr-test-analyzer-2: accepted. It is in a test.
- pr-test-analyzer-3: accepted. Each word has a case, 'task' too.
- type-design-analyzer-1: accepted. The union Doing, made in one place.
- type-design-analyzer-2: accepted. `at` is the time alone, and `stillRuns` is the list.

Validation: `npx tsc --noEmit`, `npx biome check .`, `npx vitest run`, the Change Gate.
