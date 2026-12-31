# ADR 0029: The Spending History Is Written Into the Vault

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers

## Context

The daily and monthly messages (ADR 0021, 0025) are read once and scroll away. The user wants a history to follow in the
vault: trends, totals and what is left.

- **The past changes.** A card purchase is booked up to four days late, nemlig.com refunds for 14 days (ADR 0022), and a
  payee moves when the user corrects the category note.
- **The figures existed only as the text of a message.**

## Decision

- **`workspace/skills/spending-notes.ts` is a script body** (07:05, no model, silent). It writes `<vault>/personal/spending/`: an
  overview, and a note per month with its days, payees and products. `bun scripts/bank.ts notes` does the same at once.
- **Every note is made anew from the ledgers at every run,** past months too. Nothing is appended, so a late purchase, a
  refund on a nemlig.com receipt or a new category ends up in its own month, and a run can be repeated. A refund to the
  bank account counts as money that came in, in the month it is booked. A note that would say the same is not written.
- **The figures of a month have one source,** `src/core/month-figures.ts`, for the message and the note. Those of a week are
  in `src/core/week-figures.ts`.
- **"Left" is what the bank says is available on the accounts,** which is after reserved card purchases, and without a
  credit limit. A day on which an account was not read has no sum. An account that the bank access lost counts up to its
  last read, so that the days before it keep their sum. A month whose last day has no sum shows the newest one with its day.
- **Bills to come are the bank's pending rows.** They are taken off what is left, and the note says that income to come is
  not in it: the bank does not announce it.
- **What is not whole is marked,** in every table, by one check (`coverageOf` in `src/core/spending.ts`): a month or week that
  is not over, that began before the ledger, that was not read to its end, or in which an account was lost. Such a week has
  no "left of the budget", unless being not over is all it lacks: missing purchases would look like money not spent.
- **An account that is lost is named at the top of the overview from then on.** Later weeks and months are of the accounts
  that are left, and are not marked one by one: an account the user leaves out on purpose would mark them all for ever.
- **The words on incoming payments stay withheld** (ADR 0020): the notes have sums of what came in, and no sender. Payees and
  products are escaped, so that a name cannot be markup or a link.

## Consequences

- The whole history of amounts, payees and products leaves the homelab: the vault is synced to the user's devices and to a
  private repository. ADR 0020 kept the ledger on the homelab, and the messages gave parts of it to chat. The user asked for
  this history there.
- An edit in these notes is lost at the next run. Each note says so.
- The weekly budget is today's, for earlier weeks too.
- Balances were first stored on 30 December 2026, so "left" starts there.

## Residual risk

- A payee's name is text a shop chose, and an agent that reads the vault reads it. It could already read it in the messages.

## Rejected alternatives

- **A note per day.** A trend would be spread over 30 notes, and a late purchase would change an old one.
- **Appending a line each morning.** It would keep every figure as wrong as it was that day.
- **A model that writes the notes.** The answer is arithmetic.
