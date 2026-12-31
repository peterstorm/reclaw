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
- **Never as a command for the shell.** Agents run what begins with a `!`, so such a reply is refused, and so is every reply while the input
  box is in shell mode.
- **Only into an input box that is seen and is empty.** Enter in a menu or under a question chooses something, and a draft would be sent
  along with the message. pi draws its menus in the box itself, where they read as something that stands in it. An agent draws its box between two lines across the pane and draws none under a menu, so what is not known
  to be an empty box is refused. A hint in an empty box is told from typed text by its style.
- **Paste, look, Enter, look.** The text goes in as one paste. The agents ask tmux to mark pastes, so they do not take its line breaks for Enter.
  Enter is pressed only once the box is seen to hold that text, and a second time only while it is seen to hold it still, since the first can
  close a list of completions. When something else stands there by then, or the screen cannot be read, no key follows. The answer says what was seen.
- **A pane is named by its id and the process that tmux started in it.** tmux counts its ids from 0 again after a restart, so the id alone could
  name another pane. The agent is not part of the name: when one ends in a shell and another is started there, a reply to an old message
  reaches the new one. The answer to the reply names it.
- **Nothing is stored.** The second line of each message and the data of each button name the pane, so they work after a restart of reclaw.
- **Every command in such a reply goes to the agent**, such as `/compact`, and only `/tmux` to reclaw. This differs from a reply to a review
  (ADR 0031), where a command is always reclaw's: here, commands are part of what one says to an agent.
- **Only in the private chat of an authorized user.** A screen is not shown in a group, whoever asks.

## Consequences

- A screen goes to Telegram when the user asks for it, with whatever is on it. Nothing of it is logged, nor is what the user writes: the desk
  sends an answer that quotes a screen itself, since the Telegram adapter logs an answer that it could not send.
- How an agent draws its screen is no interface. When one changes it, messages to it are refused, or its state is told wrongly, until
  `src/core/tmux-screen.ts` is brought up to date. The tests read screens that real agents drew.
- Each agent has a profile in that file with everything that is its own: the style of its hints, the keys under its menus, how it says that it
  works. agy's hints are grey by colour, which its theme decides: with another theme, an agy that shows a hint is refused as if it had a draft.
- A question or a permission that an agent asks for can be read in the chat. Since ADR 0036, most can be answered there too.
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
