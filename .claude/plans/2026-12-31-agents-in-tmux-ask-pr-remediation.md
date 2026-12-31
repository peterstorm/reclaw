# Agents in tmux ask in the chat: remediation of the review

Source: run.asks-r1, seven reviewers and three verifiers. 6 critical findings (3 defects), 30 advisories. All repaired.

## Critical

1. **An answer in own words that begins with a no was never sent** (code-reviewer-1, architecture-tech-lead-1). The row for own words was known by its
   label, which the user's words replace. It is known by its place now: the last row below two answers at least.
2. **One user who cannot be reached made the others hear of the same thing every ten seconds** (code-reviewer-2, silent-failure-hunter-1,
   architecture-tech-lead-2). What was told is kept for each chat, and a refusal by Telegram is final.
3. **A lost report said "press again" after Enter** (silent-failure-hunter-2). A press on an answer that breaks says to look first.

## Advisory

- code-reviewer-3: accepted. While an answer is given only the question itself is compared (isSameQuestion), so a scrolled screen does not stop it. The id in a button keeps the whole screen, so an old button does not answer a repeat of the question.
- code-reviewer-4: accepted. The wait is taken off when work goes on.
- code-reviewer-5: accepted. rowForReply decides it for the message and for the desk.
- silent-failure-hunter-3: accepted. A closed screen without a readable menu is 'not known'.
- silent-failure-hunter-4: accepted. An outcome of its own, 'not written', which says that the words may stand there.
- pr-test-analyzer-1: accepted. Both guards have a case of their own.
- pr-test-analyzer-2: accepted. A shorter line from the first column is tried.
- pr-test-analyzer-3: accepted. The question changes under the paste in a test.
- pr-test-analyzer-4: accepted. Work, a question and rest are run in one test.
- pr-test-analyzer-5: accepted. Fake timers show the second round, and none after the stop.
- type-design-analyzer-1: accepted. Menu is a union; only a question has ownWords.
- type-design-analyzer-2: accepted. answerMenu takes an Answer, which only answersTo makes, or words with their row.
- type-design-analyzer-3: accepted. The question is a MenuId, or null for a menu that cannot be read, which is one question however it changes.
- type-design-analyzer-4: accepted. Signs are part of the hash, spaces are not.
- comment-analyzer-1: accepted. The comment and ADR 0036 say what is hashed.
- comment-analyzer-2: accepted. The header says what is read and what is not checked.
- comment-analyzer-3: accepted. ADR 0036 and the type say: a menu without a yes or a no.
- comment-analyzer-4: accepted. ADR 0036 says whichever is longer.
- comment-analyzer-5: accepted. The sentence is split.
- comment-analyzer-6: accepted. README names the answers that the chat may give.
- comment-analyzer-7: accepted. The glossary and Menu.marked name the exception.
- comment-analyzer-8: accepted. The comment names the arrows too.
- comment-analyzer-9: accepted. The property checks the whole command now.
- architecture-tech-lead-3: accepted. rowForReply in the core, used by both.
- architecture-tech-lead-4: accepted. The same defect as silent-failure-hunter-2, repaired with it.
- architecture-tech-lead-5: accepted. Only an answer and a reply take the lock.
- code-simplifier-1: accepted. The field is gone.
- code-simplifier-2: accepted. It reads shows.input.menu.
- code-simplifier-3: accepted. rowsOf gives a list that is never empty.
- code-simplifier-4: accepted. isTextOf compares the texts.
