# ADR 0025: The Daily Message Tells What Was Newly Booked

- Status: Accepted
- Date: 2026-12-30
- Deciders: Reclaw maintainers

## Context

The user wants to follow the spending from day to day, not only in the monthly summary (ADR 0021). The bank
is read once a day, at 06:40 (ADR 0020).

- **A purchase has no reliable day.** Jyske books a card purchase up to four days after it was made and
  gives the day of booking. A message about "yesterday" would miss purchases, and later ones would never
  be told.
- **A purchase that is not booked yet has no row.** Only the difference between the booked balance (`ITAV`)
  and what is left of it (`FWAV`) shows that money is reserved.
- **A run can be repeated.** The scheduler retries, and only the last attempt reaches the user.

## Decision

- **News is what the ledger first stored in the 24 hours up to the message,** whatever day it was booked. The ledger
  already keeps when a row was first seen. That is when the bank's answer had come, not when the sync began: a sync
  that is still waiting at 07:00 belongs to the next day.
- **A day of news ends at 07:00, when the message is sent.** A row read later belongs to the next day's message. So each
  row is news on exactly one day, a retry lists the same news, and no state is kept about what was sent. The month so far and
  the reserved sum follow the ledger as it is at the retry.
- **The rows of an account's first read are its history,** not news. So are older rows that a later read of the full
  history adds, as after a new consent.
- **No news, no message.** Money that came in, own transfers and savings are not spending and send nothing.
- **The message also has the month so far:** all spending, the bills in it, food and the number of grocery purchases.
  Food is compared with the same days of the month before only when the ledger covers both and every account was
  read that day. The monthly summary uses the same rule.
- **Reserved money is one sum,** from balances read the same day.
- **What may be missing is said:** a ledger that starts in the month, an account not read today, an account the bank
  access no longer covers.
- **`workspace/skills/daily-spending.ts` is a script body,** with the category note of ADR 0021. No model takes part.

## Consequences

- Most messages are about the day before. After a weekend one message has all of it.
- If no message could be sent on a day, the next one does not list its rows. They are in the month so far.
- The first payment of an account that was empty when it was first read is taken for history. It counts in the month.
- The hour is in the skill's YAML and in `DAILY_HOUR`. A test compares them.

## Rejected alternatives

- **A message about the purchases of yesterday.** It cannot be right before four days have passed.
- **Remembering the last row that was told.** A failure between sending and saving would repeat or lose news.
- **Reading the bank again in the evening.** Banks allow about four unattended reads a day, and card purchases are
  booked overnight or later.
