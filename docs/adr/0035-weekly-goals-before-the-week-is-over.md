# ADR 0035: The Week's Goals Are Told While the Week Can Still Be Changed

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers

## Context

The point of the bank and food jobs is to spend less on food, and to go to the shops less often because each visit costs
more than was planned. The jobs reported both and steered neither:

- **The budget was told on Sunday,** when the week was spent. The daily message (ADR 0025) had the month so far.
- **The number of purchases was counted and never held against anything.**
- **A week was cut by the day of booking.** The bank books most purchases on the next working day, so
  Monday has what was bought from Friday to Sunday. Every week began with the weekend before it, often the dearest days.

## Decision

- **The user sets two goals in the watchlist note:** `Weekly food budget` and, new, `Weekly purchases in shops`. Both
  are optional. Nothing is suggested or set by code.
- **The daily message holds the week against them:** what was bought, what is left of each goal, or how far over it is.
- **A week is Monday to Sunday by the day of purchase,** read as what was booked from its Tuesday to the Monday after
  it. The table in the vault (ADR 0029) uses the same rule from `week-figures.ts`.
- **The daily message is about the week of two days ago.** A purchase is booked a day later and read the morning after
  that. So Tuesday's message closes the week before, and Wednesday's opens the new one.
- **Purchases are counted, not visits.** The bank does not say which payments were one visit.
- **No goal is called met in a week with missing days,** in any message or in the vault. The sum is shown and marked.
  `goalLines` asks for this, so that no caller can leave it out.
- **A watchlist that is missing or does not parse is said in the message,** which is otherwise sent as it is. A vault that
  cannot be read at all fails the run, as it does for the category note, and the scheduler tries again.

## Consequences

- The message is one to two days behind the shops, more over a weekend. `Reserved on the card` shows, as one sum, what is
  still to come.
- What the bank books later than the next working day can count in the week after.
- After a Monday that is a holiday, the weekend before it is booked on Tuesday and counts in the week after.
- A payment that is booked on the day it is made, as some by phone are, counts in the week before when made on a Monday.
- The Sunday message keeps its own seven days of booking up to that Sunday (ADR 0026) and holds them against the same
  goals. They are seven days of purchases too, mostly from Friday to Thursday: that weekend is booked on Monday.
- An account that the bank access lost before the week began does not make the week incomplete: it may be closed.
- A day without news sends nothing, so it repeats no goal.

## Rejected alternatives

- **The day of purchase from the receipts.** They are a day faster, and lack every shop without an account to read.
- **A warning when a goal is nearly used up.** The message is daily already, and a second one is noise.
- **A goal in code when the user has set none.** What a household can keep to is not for code to say.
