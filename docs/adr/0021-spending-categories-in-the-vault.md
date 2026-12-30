# ADR 0021: Spending Categories Live in the Vault, and Code Writes the Monthly Summary

- Status: Accepted
- Date: 2026-12-30
- Deciders: Reclaw maintainers

## Context

The user wants to see where the money goes each month, food first: how often they shop, and how much is
takeaway or delivered. The bank ledger (ADR 0020) has a payee per payment and no category. Jyske sends no
merchant category code either.

- **The payees are private.** Which shops a person uses says where they live and what they do. This
  repository is public.
- **The same question comes every month,** and its answer is arithmetic.

## Decision

- **The categories are fixed in code** (`src/core/spending-categories.ts`), because the summary treats some
  of them differently: food is broken down, bills are compared one by one, savings are not spending.
- **Which payee belongs where is in one vault note,** spending-categories under personal/finance: a heading
  per category and a list of payees. A rule matches whole words of a payee's name, and the longest wins.
- **The note is parsed strictly.** An unknown heading, a line that is no list item, or a payee under two
  categories is an error with its line number. No answer is given until it is mended, because a rule
  that is skipped would look like money not spent.
- **A payee without a rule is listed by name,** never guessed.
- **`workspace/skills/bank-summary.ts` is a script body.** No model takes part. It runs on the 4th at 07:00:
  a card purchase is booked up to four days late.
- **A month is compared only with a complete one.** The ledger must cover both from their first day, and
  every account that the bank access covers must have been read after the month ended. The message says when the
  month itself starts late or is not read to its end. A month before that is not whole only drops the comparison.
- **An account the bank access no longer covers holds nothing back.** It is named, and nothing is compared, only while
  its last read lies in one of the two months.

## Consequences

- Chat looks up a new payee on the web and adds one line to the note; the user can correct it. The answer
  is then the same every month, because only the note decides.
- `bank.ts spending` and `summary` need the note. `transactions` and `status` do not.
- What was bought is unknown: a bank payment has a shop and an amount.
- Purchases are counted, not shopping days, since the day of booking is not always the day of purchase.
- A bill that comes every third month shows as "not there last month" each time.

## Rejected alternatives

- **A rules file in the repository, or an ignored one beside it.** The first publishes the payees. The
  second has no backup, and the user cannot edit it from a phone.
- **A model that sorts payees for each summary.** It would answer differently from month to month, and it would have to be
  checked against the list this note already is.
