# Fugue reviews: remediation

Branch `feat/fugue-reviews`. Source review: `run.rc-r1`, all seven reviewers over the whole branch. Six criticals, all upheld by three verifiers and repaired: a chat that fails held up the others, an ended run was stored half-applied, a review took on the outcome of its run, and a list was used for reviews that are newer than it. 37 of 37 advisories are accepted, the rest deferred. Policy: `run.rc-p1`. No Change Gate exceptions.

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-2 | accepted | An end is no longer stored: the next round finds it again with the same words. Tested with a failing first edit. |
| code-reviewer-3 | accepted | Each chat is handled on its own, and a refusal is stored. |
| code-reviewer-4 | accepted | “Show all” has its own answer, and a failure here no longer blames Fugue. |
| silent-failure-hunter-2 | accepted | A refusal says its status and that another press will not help. |
| silent-failure-hunter-3 | accepted | Failed presses are logged each time. Rounds clear every subject they report. |
| silent-failure-hunter-4 | accepted | Following, storing and showing have subjects of their own. |
| silent-failure-hunter-5 | accepted | Separate answers for Fugue, for “Show all” and for a failure here. |
| silent-failure-hunter-6 | accepted | The failure names the paths and codes, never the values. |
| silent-failure-hunter-7 | accepted | The code of the error or of its cause is added. |
| pr-test-analyzer-2 | accepted | The test moves the clock on after the shutdown. |
| pr-test-analyzer-3 | accepted | A press during a held send is tested. |
| pr-test-analyzer-4 | accepted | A second chat that fails, and the edit of both, are tested. |
| pr-test-analyzer-5 | accepted | Two reviews of one run in two chats give one alarm in each. |
| pr-test-analyzer-6 | accepted | The wiring test presses the button that was sent; the adapter test dispatches a callback query. |
| pr-test-analyzer-7 | accepted | The client test asserts the signal. |
| type-design-analyzer-1 | accepted | The state is a union: waiting, or decided with what the messages say. |
| type-design-analyzer-2 | accepted | The arrays and their entries are read-only. |
| type-design-analyzer-3 | accepted | The answer to a decision is parsed. |
| type-design-analyzer-4 | accepted | Only `run-not-found` means that the run is unknown. |
| type-design-analyzer-5 | accepted | The access is parsed by one schema in the core, and its origin is branded. |
| comment-analyzer-2 | accepted | The comment moved to the send and names the right moment. |
| comment-analyzer-3 | accepted | The ADR names the right moment and that the first copy is not kept up to date. |
| comment-analyzer-4 | accepted | The README and the port claim only that a review is not forgotten. |
| comment-analyzer-5 | accepted | Each chat is stored as told, and the comment says what is left. |
| comment-analyzer-6 | accepted | The comment covers both callers. |
| comment-analyzer-7 | accepted | The header names the state of a run. |
| architecture-tech-lead-3 | accepted | A review with another opening than the listed one is left to the next round. |
| architecture-tech-lead-4 | accepted | `planRound` in the core decides it and is tested with plain data. |
| architecture-tech-lead-5 | accepted | The state is a union, and an end is never stored. |
| architecture-tech-lead-6 | accepted | Each chat is handled on its own. |
| architecture-tech-lead-7 | accepted | Each chat is stored as told. |
| architecture-tech-lead-8 | accepted | There is one lock for each review. A press still waits for the edit of its own message, as every update does. |
| code-simplifier-1 | accepted | A pause has one `wake`. |
| code-simplifier-2 | accepted | The parts are parsed by the one schema. |
| code-simplifier-3 | accepted | The table is gone. |
| code-simplifier-4 | accepted | The authorization comes first. |
| code-simplifier-5 | accepted | The store and the access are one optional value. |
