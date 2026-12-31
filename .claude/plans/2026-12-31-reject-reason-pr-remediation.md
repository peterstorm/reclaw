# Remediation: feat/reject-reason

- Branch: `feat/reject-reason`
- Review: `.claude/reviews/review-and-fix-runs/run.reclaw-reason-r1`, scope: all changes of the branch
- Policy: `.claude/reviews/review-and-fix-runs/run.reclaw-reason-p1`, sha256 9f1f6a22
- Refuted criticals: none

## Criticals

None.

## Validation

`bunx biome check src`, `bun run build`, `bunx vitest run`, Loom's Change Gate.

## Advisories

- code-reviewer-1: accepted. Reject only asks, however often it is pressed. “Just reject” is a button of its own.
- code-reviewer-2: accepted. A review is known by its text when nothing is stored about it any more, and the user is told that nothing was decided.
- code-reviewer-3: accepted. The messages of “Show all” are stored with the review.
- code-reviewer-4: accepted. The text now asks for a reply to the same message.
- code-reviewer-5: accepted. The variation selector is removed, and a text is a yes when each of its words says so.
- code-reviewer-6: accepted. The question names everybody who can read the run in Fugue.
- silent-failure-hunter-1: accepted. A review is known by its text when nothing is stored about it any more, and the user is told that nothing was decided.
- silent-failure-hunter-2: accepted. The warning has the chat and the answer.
- pr-test-analyzer-1: accepted. A property test uses every word of the list.
- pr-test-analyzer-2: accepted. The variation selector is removed, and a text is a yes when each of its words says so.
- pr-test-analyzer-3: accepted. A test presses Reject four times at once from two chats.
- type-design-analyzer-1: dismissed. A text from Telegram is never blank, `replyMeaning` is the only source, and no path was found. A brand would guard a state that nothing makes.
- type-design-analyzer-2: accepted. `MessageOptions` forbids `asks`.
- type-design-analyzer-3: accepted. `reply` is a `ReplyHandler`.
- comment-analyzer-1: accepted. Reworded.
- comment-analyzer-2: accepted. Reworded.
- comment-analyzer-3: accepted. Reworded.
- comment-analyzer-4: accepted. Reworded.
- comment-analyzer-5: accepted. A review is known by its text when nothing is stored about it any more, and the user is told that nothing was decided. The ADR names the messages of “Show all” as the exception.
- architecture-tech-lead-1: accepted. A review is known by its text when nothing is stored about it any more, and the user is told that nothing was decided.
- architecture-tech-lead-2: accepted. The messages of “Show all” are stored with the review.
- architecture-tech-lead-3: accepted. `planReply` in the core has the whole policy.
- architecture-tech-lead-4: accepted. Reject only asks, however often it is pressed. “Just reject” is a button of its own.
- code-simplifier-1: accepted. `reply` is a `ReplyHandler`.
