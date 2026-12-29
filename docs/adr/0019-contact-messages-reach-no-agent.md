# ADR 0019: Contact Messages Reach No Agent

- Status: Accepted
- Date: 2026-12-29
- Deciders: Reclaw maintainers

## Context

Anyone can write through the contact form on dotslash.dev. The morning briefing, a `scheduled` run with
Bash, the calendar, Garmin credentials and memory, read those messages as part of its prompt. Its text
said to show them, not that they were untrusted, and no wording could enforce that. A message with
instructions in it could therefore have acted as the user.

## Decision

`workspace/skills/dotslash-contacts.ts` is a script body: code reads the file and sends the messages to
Telegram as they were written. No model sees them.

- **Each text stays in its own code block.** Backticks are replaced, so a sender cannot end the block or
  add a link, a mention or a format.
- **One Telegram message per run**, starting with 📨. Long texts are cut and the rest is counted, with the
  command that shows everything.
- **A reply to it goes to chat without the quoted text**, like a file sent in reply to a mail answer
  (ADR 0018). The 📨 is how it is recognised, which is why the message is never split.
- **Silence means nobody wrote.** A file that cannot be read fails the run, where it used to look like a
  day without messages. New lines that are not a contact are counted in the message.
- **Twice is better than never.** The progress is stored before the message is, so a run within an hour of
  the last one starts where that one did.

`workspace-skills.test.ts` fails when a prompt body mentions the contacts file.

## Consequences

- No summary and no "looks like spam". The user reads the messages.
- To let chat help with an answer, the user pastes the text, and then it is in chat.

## Residual risk

- If Telegram refuses the formatted message, the adapter sends the same text unformatted, and Telegram
  makes links of the addresses in it.
- Chat and other unsandboxed runs have a shell and could read the file themselves. Nothing asks them to.

## Rejected alternatives

- **Tell the model that the messages are data.** Nothing enforces it.
- **An isolated model per message,** as for mail. There is no question to answer; the message itself is
  what the user wants to see.
