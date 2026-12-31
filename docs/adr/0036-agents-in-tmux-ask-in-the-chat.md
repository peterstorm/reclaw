# ADR 0036: Agents in tmux Ask in the Chat

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers

## Context

`/tmux` (ADR 0033) shows what the agents in tmux do when the user asks. An agent that needs a permission or an answer stands still until the
user happens to look, and then the answer still had to be given at the computer.

Agents ask with a menu: numbered rows, one of them marked, where Enter chooses. A wrong Enter approves a command. What stands above the rows
is partly the agent's own frame and partly text that a model wrote, such as the command it wants to run.

## Decision

- **The chat is told of three things.** An agent that has asked the same thing in a menu for a minute, one that ended its answer with a question a
  minute ago, and one that rests for a minute after ten or more at work. Each is told once, with the end of the screen, to every authorized user in their private chat. One who cannot be reached holds up no other.
  A menu without a yes or a no, such as that of a command, is told of only when the agent was at work before it. An agent that already rested when
  reclaw started is not told of. `RECLAW_TMUX_NOTICES=off` turns it off.
- **An agent that goes on by itself is at work.** Claude says under its answer what of its own still runs. While that is an agent, a workflow, a
  monitor or a task, it is not done, and only a question is told of. A shell alone does not count, since it can be a server that never ends. It
  counts only under an answer that can be seen, since the line stays there when a later turn is broken off. pi says that it works in the edge of
  its input box, so where that stands and no menu can be read, the box is only printed over, as by an extension. The overview and the notices
  ask the same function what an agent is at.
- **A question in words counts too.** Agents often ask at the end of an answer, where the screen looks like that of one that is done. When
  the last paragraph of an answer has a question mark, the chat is told of it, however short the work was. A list belongs to the
  paragraph above it. For Claude the answer is what stands above the line that says how long the turn took, since what it shows below that line has
  question marks of its own. It has no buttons: a reply to the message is typed into the input box, as in ADR 0033. A look at which the end of
  the answer cannot be seen says nothing about it, and one that shows only its last words is taken for the same.
- **Each answer in a menu is a button.** It names the pane, the number of the answer and the question, by a short hash of the screen down to
  the last answer, without spaces and the mark. When the pane asks anything else by then, nothing is pressed and the user sees what it asks now.
- **Mark, look, Enter, look.** The mark is moved with the arrows. Enter is pressed once, and only while the mark is seen on that answer under that
  same question. A digit would choose at once in Claude, before anything could be seen, and what it does in agy is not known.
- **A permission is given for this once, and only by words that are known**: "Yes" and agy's "Yes, run command". Every other yes ("always allow",
  "switch to auto mode", or words that a new version brings) has no button and is given at the computer. A no always has one.
- **No yes to what the user cannot see.** All of the question must be on the screen and in the message: the line across the pane that it begins
  under, no mark of the agent that something is left out, and no more text than a message holds.
- **What a model wrote cannot pass for the frame.** Agents set what they quote at least one column in, so only a line from the first column across
  the whole pane counts as the edge. A menu is a question of Claude, where every answer has a button, only when Claude's title "Ask" is the first
  line under that edge.
- **What came of Enter is never guessed.** When it cannot be read or shown, the chat says to look, and not to press again.
- **A question can be answered in own words.** A reply to the message that shows it goes into the row "Type something else", and Enter follows once
  the words are seen there. A reply to an older message is not an answer, and is refused as before.
- **Nothing is stored.** After a restart, a question in a menu that still stands is told of again. How long an agent worked is what reclaw saw
  or what the agent says itself, whichever is longer. The time that it waited for an answer does not count.

## Consequences

- The end of a screen goes to Telegram without being asked for. Nothing of it is logged, nor is an answer.
- Questions where rows are ticked are told of like others, and are answered at the computer. So are menus without numbers (pi's, and agy's
  settings) and any other menu.
- A monitor that never ends keeps an agent from being told of as done.
- An agent that needs the user and does not ask is not noticed. Reclaw counts on the agents' own instructions to have them end with the
  question (the rule on when to stop, in the user's dotfiles), and cannot see to it. A question that is only polite is
  told of as well. A model that judges each ending would find more, and would cost something each time that an agent stops.
- A question in words that stood there before reclaw started is not told of, unlike one in a menu: most of those are old.
- A long command has no yes in the chat. The message says so.
- How an agent draws its menu is no interface. When one changes, buttons go missing before a wrong one appears.
- A question that is asked again with nothing else changed on the screen has the same hash. An old button then answers it, with the same words
  in sight.
- Own words that are pasted but not seen in their row stay where they are. The chat says that they have to be removed at the computer.
- When the screen changes size while a question in a menu stands, it counts as another, and is told of again.
- Between the last look and Enter, somebody at the computer can move the mark. That is a moment of milliseconds.

## Rejected alternatives

- **A hook in each agent** that says it waits. Such hooks exist for Claude alone, have to be set up in each, and still leave the answer to the
  screen.
- **Offer every answer.** One tap on a phone would grant more than the user has read.
- **Leave out what is known to grant more.** Words that are new would get a button.
