# Questions in words: what became of the review

Branch `feat/tmux-questions`, the whole change. Review `run.words-r1`: 7 reviewers, no critical finding, 18 advisories, all accepted. Nothing was refuted. Decisions: `run.words-p1`.

The main one, found by three reviewers: an ending that cannot be seen was a value like any other, so one odd look had a question told of twice.

- code-reviewer-1: accepted. A paragraph that is set in deeper than the item above it belongs to that item.
- code-reviewer-2: accepted. Only an ending that asks gets a minute of its own. Anything else that changes does not put off 'done'.
- silent-failure-hunter-1: accepted. Any words after the time are read. 'done 6:40 PM · 1 monitor still running' was seen on a real screen; one without 'done' was not.
- pr-test-analyzer-1: accepted. Changes after the notice are in a test: a count that goes on is told of as done once.
- pr-test-analyzer-2: accepted. The property has two questions and a statement too, and compares with the screen that was told of, whatever kind the notice is.
- pr-test-analyzer-3: accepted. Dashes, dots, stars, both kinds of numbers and items of two paragraphs each have a case.
- type-design-analyzer-1: accepted. Ending is a union of said and unknown. A look at which it is unknown keeps what was known.
- type-design-analyzer-2: accepted. Only one form is kept, the text as it is said. isSameEnding compares two of them.
- comment-analyzer-1: accepted. ADR 0036 says three things.
- comment-analyzer-2: accepted. ADR 0036 says: a question in a menu.
- comment-analyzer-3: accepted. ADR 0036 says: a question in a menu.
- comment-analyzer-4: accepted. ADR 0036 says: each answer in a menu, and that a question in words has no buttons.
- comment-analyzer-5: accepted. ADR 0036 names the rule and says that reclaw cannot see to it.
- comment-analyzer-6: accepted. The comment names both causes.
- architecture-tech-lead-1: accepted. The union, and an ending of which only the last words are in sight is the same one. Both looks are in a test.
- code-simplifier-1: accepted. The pattern has one name, SIGNED.
- code-simplifier-2: accepted. Both cases are in one guard.
- code-simplifier-3: accepted. The parameter is gone.

Validation: `npx tsc --noEmit`, `npx biome check .`, `npx vitest run`, the Change Gate.
