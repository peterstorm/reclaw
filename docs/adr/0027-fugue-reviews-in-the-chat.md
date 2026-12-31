# ADR 0027: Fugue Reviews Are Shown in the Chat

- Status: Accepted. ADR 0031 adds the reason of a rejection
- Date: 2026-12-30
- Deciders: Reclaw maintainers

## Context

[Fugue](https://github.com/peterstorm/fugue) runs can stop at a gate until somebody approves their output. The user
wants to do that in the chat they already have with reclaw. Fugue has a Telegram bot of its own, but Telegram gives
the updates of one bot to one program, and reclaw is that program.

From 0.27.0 a Fugue host can leave showing its reviews to another app: it lists the open ones, and
takes a decision about one of them.

## Decision

- **Reclaw asks, every five seconds.** It has no web server, and Fugue calls nobody. A round that failed, or that was
  missed while reclaw was down, is made up for by the next one.
- **A team's token, never the admin token.** It sees and decides the runs of one team.
- **Only the authorized users can decide,** by the check every message goes through. Fugue records the team of the token as
  the approver. It does not know who pressed.
- **A decision names the opening that was shown.** A run that was sent back has another one, so an old button never
  approves an output that nobody read.
- **The message is reclaw's text first, then the output,** as plain text. The output is untrusted: it cannot pass for the
  question, be read as markup, or hide that it was cut. "Show all" sends the rest, up to 20 messages.
- **A review is stored before it is sent,** in the Redis hash `reclaw:fugue-reviews`, and removed when its run has ended. A restart
  does not forget one. When reclaw stops after a message is sent and before that is stored, the message comes twice. The
  buttons of both work, but only the second is kept up to date.
- **A review that Fugue lists no more** was decided somewhere else or has expired. Reclaw asks how the run is, and says that in the
  same message until the run has ended. It does not guess which way such a review went: the run can have been sent back and
  decided again. A run that fails after its review gets a new message, because an edited one
  notifies nobody.
- **No agent gets the token.** `FUGUE_TOKEN` is not in the environment of an agent run, and no skill can ask for it.

## Consequences

- `FUGUE_URL` and `FUGUE_TOKEN` turn it on. Without them nothing asks Fugue.
- The token is kept from agents only as well as reclaw's other secrets are. A run that is not sandboxed has reclaw's own user id and can read
  what that user can (ADRs 0005, 0013). So do not let an agent of reclaw write what a Fugue gate is there to check
  against it.
- The text of a review, with the start of its output, is in Redis until its run has ended, and in the chat after that.
  Telegram can read it. Do not connect a Fugue host whose outputs may not leave it.
- A host that cannot be reached is only in the log. Its reviews wait, and expire when their time is up.

## Rejected alternatives

- **Fugue's own Telegram bot.** It works, but it is a second chat, and it cannot share reclaw's bot.
- **A web server in reclaw that Fugue calls.** It needs an address, a secret and retries, and still a way to catch up.
- **A BullMQ job for each review.** The state is Fugue's. A queue would be a second copy that can disagree.
