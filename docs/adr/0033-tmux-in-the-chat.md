# ADR 0033: tmux in the Chat

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers

## Context

The user runs several coding agents side by side, each in a tmux window of the machine that reclaw runs on. Away from it, there was
no way to see which of them works, which is done and waits, and what it said, and no way to answer one.

Claude Code has a way for sessions to message each other. A session takes such a message for that of another agent, not of the user, and it
exists for Claude alone. What is typed into the terminal is the user's word, for every agent.

## Decision

- **`/tmux` shows every pane of every session**: its name, place and program, whether the agent in it works, waits or asks, and what it did
  last. A number under the message shows that pane: the end of its screen.
- **A reply to a message about a pane is typed into it and sent**, and so is one to the question that "Write" asks. The agent gets it as if
  the user sat there, with the rights it has there.
- **Only agents are written to** (`claude`, `pi`, `agy`). In a shell, a message would be a command.
- **Only into an input box that is seen and is empty.** Enter in a menu or under a question chooses something, and a draft would be sent
  along with the message. An agent draws its box between two lines across the pane and draws none under a menu, so what is not known
  to be an empty box is refused. The grey hint in an empty box is told from typed text by its style.
- **Paste, look, Enter, look.** The text goes in as one paste, which no agent takes for keys. Enter is pressed only once the box has text, and
  a second time only while it still has it, since the first can close a list of completions. The answer says what was seen.
- **A pane is named by its id and its process.** tmux counts its ids from 0 again after a restart, so the id alone could name another pane.
- **Nothing is stored.** The second line of each message and the data of each button name the pane, so they work after a restart of reclaw.
- **Every command in such a reply goes to the agent**, such as `/compact`, and only `/tmux` to reclaw. This differs from a reply to a review
  (ADR 0031), where a command is always reclaw's: here, commands are part of what one says to an agent.
- **Only in the private chat of an authorized user.** A screen is not shown in a group, whoever asks.

## Consequences

- A screen goes to Telegram when the user asks for it, with whatever is on it. Nothing of it is logged, nor is what the user writes.
- How an agent draws its screen is no interface. When one changes it, messages to it are refused, or its state is told wrongly, until
  `src/core/tmux-screen.ts` is brought up to date. The tests read screens that real agents drew.
- agy was not signed in when this was built. Its login menu is refused, and its input box is expected to look like Claude's, which nobody has seen
  yet. If it does not, agy can be looked at and not written to.
- A question or a permission that an agent asks for can be read in the chat and is answered at the computer.
- Between the last look and the key, somebody at the computer can open a menu. That is a moment of milliseconds.
- When reclaw is killed between Enter and its answer, Telegram delivers the reply again, and it is typed twice. Every other failure is answered, so
  the reply counts as dealt with.
- Only the default tmux server of the user that reclaw runs as is shown.
- A photo or a file that replies to a pane goes to the agent chat, as before.

## Rejected alternatives

- **Claude's messages between sessions**, for the reasons above.
- **Send the keys without looking.** A "no" would press Enter on "Yes".
- **Know every menu, and type otherwise.** A menu that is new would be typed into.
- **Clear a draft first.** It is something that the user wrote.
- **Store which message is about which pane.** The message says it already.
