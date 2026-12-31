# ADR 0031: A Fugue Review Is Rejected With a Reason

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers
- Extends: ADR 0027

## Context

Reject ended a Fugue run with the same words every time: "Rejected in Telegram". Whoever started the run learned that the
answer was no, and had to come and ask why. For a pull request that is a session of a coding agent, which waits for
the answer and could go on at once if it knew what to change.

Fugue takes a reason with a rejection and gives it to whoever reads the run. It takes one decision for each review, so a
reason cannot be added afterwards.

## Decision

- **Reject asks why, and decides nothing yet.** The press sends a question that opens the user's keyboard for a reply.
  The reply rejects the review and is the reason, word for word.
- **To reject without a reason is another button.** After the question, "Just reject" stands where Reject was, in that chat. Telegram can
  deliver a press twice, and a thumb can tap twice: pressing Reject any number of times asks once and decides nothing.
- **A reply to the review itself does the same as one to the question,** without a press, and so does one to a message of "Show all".
- **Words never approve.** A reply of nothing but words that say yes ("ok", "Yes, merge it", 👍) decides nothing and points to the button.
  The list of such words is short and fixed. Everything else is a reason: the worst that a misread reply can do is a no.
- **Reclaw takes such a reply before the message handler gets it,** by the ids of the messages it stored with the review. When
  nothing is stored any more, it knows the review and the question by their text, and answers that nothing was decided: an agent would
  take a late reason for an order.
- **A reply that starts with `/` is a command,** whatever it replies to.
- **Only authorized users,** by the check every message goes through.

## Consequences

- The reason goes to Fugue and to everybody who can read the run there. The question says so.
- Only text counts. A photo or a file that replies to a review goes to the agent chat, as before.
- When the stored reviews cannot be read, nobody knows whose reply it is. The update then stays unacknowledged and Telegram sends it
  again, as for a message that cannot be queued.
- A review that is over cannot be talked about with an agent by replying to it. Naming it in a message of its own works.
- The messages of "Show all" have no text of their own to be known by. A reply to one goes to the agent chat once the run has ended.
- A stop between the question and its save leaves a question that is not stored. A reply to it is told to press a button of the review.
- Without a reason, Fugue gets "no reason given".

## Rejected alternatives

- **Reject at once and ask afterwards.** Fugue has no place for a reason that comes after the decision.
- **A third button, "Reject and say why".** With "Show all" the row would have four, which a phone cuts short.
- **A second press of Reject rejects without a reason.** A double tap would then decide before anything can be written.
- **A model that reads the reply** and decides between yes, no and a question. A no would then depend on its reading, and a yes could.
