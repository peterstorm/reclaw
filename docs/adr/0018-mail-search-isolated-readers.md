# ADR 0018: Mail Search with Isolated Readers

- Status: Accepted
- Date: 2026-12-23
- Deciders: Reclaw maintainers

## Context

The user wants answers out of their Gmail from Telegram. Anyone can send an email, so every email is
untrusted text, and a model that reads one can be talked into anything. Chat has a shell, `sudo`, the
web and memory. An email that reaches chat therefore reaches the machine.

A run with `allowedTools: []` is not enough. With Claude CLI 2.1.354 such a run still started five MCP
servers and ran Cortex's hooks, which store what they see, and it left a transcript.

## Decision

`/mail <question>` is a command run by code. Chat cannot call it and never receives its result.

1. **Plan.** An **isolated model** sees the question and today's date and returns a mail plan. Code
   builds the Gmail queries from it; terms are reduced to letters, digits and `@ . _ + & -` and quoted, so
   they cannot add an operator.
2. **Search.** `gmail.readonly`. Senders and words are separate queries, plus one for bills when the
   question is about one, and their results are read in turn. In one query, newer emails with a common
   word bury the sender. The planner adds the short words companies put in their names (`from:"el"`),
   because an invoice sent through a billing service often names no trade. Emails are read in rounds of
   8, at most 40 per question, until a round gives an answer. If none does and fewer than 40 were read,
   code widens the search once by dropping dates and attachment filter. An email never influences a
   search; the message says when matching emails were left unread.
3. **Read.** One isolated model per email, three at a time. Emails that look like a login code or a
   password reset are withheld from it: only `screenMail` makes the `ReadableMail` a reader takes. A
   failed run costs one email; a usage limit, an expired Claude login or any other failure the next run
   would share stops the search.
4. **Check.** The reader's quote must be in the email, apart from spacing. `verifyQuote` is the only
   maker of a `VerifiedFinding`, and the formatter takes nothing else.
5. **Send.** Every field is one line without links, mentions or commands. Code adds sender, date and
   subject, and a warning when Gmail's sender checks failed. Plain text, previews off.

**Isolation** is `--tools "" --strict-mcp-config --setting-sources "" --no-session-persistence
--disable-slash-commands --system-prompt …`, in an empty directory. Each run's startup report is
checked, also when the run timed out or crashed: a tool, an MCP server or a hook stops the search, and so
does a reply without a report. The planner
runs first and sees no email, so a CLI update that breaks isolation is normally caught before any email
is read. `scripts/verify-mail-isolation.ts` checks it live, including that nothing is left on disk.

**Replies.** Chat puts the replied-to text in its prompt. Every mail message starts with a header line of
📬 and the questions. A reply to one becomes a follow-up mail question that carries only the questions; a
reply with a file is chat with the quoted text removed. Nothing is stored to make this work.

**Logs** get failure kinds, HTTP statuses and error names, never the question, the query or email text.

**The login** is a refresh token in `~/.local/state/reclaw/gmail/login.json` (0600), written by
`scripts/gmail-login.ts`, which refuses a login with any other permission than `gmail.readonly`.

## Consequences

- Claude only. Pi's isolation is unchecked, so there is no fallback.
- The search is detached from Telegram ingress: other messages are not held back, and a restart loses it.
- Attachments are counted, not read.
- A question without an answer costs up to 40 reader runs.
- Requests Gmail refuses for their rate, or because it is busy, are repeated up to four times.
- In Google's "Testing" mode the login ends after 7 days.

## Residual risk

- **An email can make its own answer wrong**, with a real quote. The sender is shown for that reason, and
  the From address can be forged.
- **Chat can read the login file.** It runs as the same Unix user with `sudo`. A hijacked chat could read
  mail with it. Closing this needs a separate machine.
- **Hidden text** is dropped only for common techniques; white on white reaches the reader.
- **Login-code detection** goes by wording and misses some.
- **Text the user copies** from an answer into chat is ordinary chat input.

## Rejected alternatives

- **A mail tool for chat, or the claude.ai Gmail connector.** Email text in a session with a shell.
- **The `web-reader` sandbox** (ADR 0017). It reaches the public internet, so it could send mail out.
- **An app password over IMAP.** It cannot be made read-only.
- **All emails in one reader run.** One hostile email could change the answers from the others.
