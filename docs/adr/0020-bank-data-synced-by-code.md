# ADR 0020: Bank Data Is Synced by Code, and Incoming Text Is Withheld

- Status: Accepted
- Date: 2026-12-30
- Deciders: Reclaw maintainers

## Context

The user wants to ask Reclaw about their Jyske Bank accounts. Jyske's own API is for licensed companies.
Enable Banking, a licensed aggregator, gives private users free access to accounts they linked
themselves, with a MitID approval at least every 180 days.

Two facts shape the design:

- **History is offered once.** Many banks give full history for about an hour after an approval and the
  last 90 days afterwards, and allow about four unattended reads a day.
- **Strangers write in it.** Whoever sends money chooses the text on the transfer. Chat has a shell and
  `sudo`, so that text could act as the user (the problem of ADR 0018 and ADR 0019).

## Decision

`workspace/skills/bank-sync.ts` is a script body: code reads the accounts once a day into a local SQLite
**bank ledger**. No model takes part. `scripts/bank.ts` links the bank and answers questions.

- **Everything booked is kept.** A sync adds or refreshes booked transactions and never removes one.
  Pending ones are replaced each time. The key is the bank's reference with the date and amount, or,
  without a reference, the date, amount, counterparty and text. A repeated or overlapping read stores
  nothing twice while those stay the same.
- **History is read right after an approval,** and the answer is stored as it came before it is parsed. A
  parsing mistake can then be mended without the bank. Its booked rows enter the ledger at once, so a
  later request that fails cannot lose them.
- **A history read is followed by a dated one.** Jyske's history answer has booked rows only; the bills to
  come are in the dated answer.
- **Rows that cannot be read are reported,** with the field that did not fit. The ledger keeps them for
  the day, because a retry skips the accounts already read and only the last attempt reaches the user.
- **The words on an incoming payment are withheld** from the command's output, the sender's name included.
  Amount, date and account are shown. Outgoing payments show their payee. A row of 0.00 is withheld too.
- **A callback is accepted only for a link made here,** once. Another person's callback would connect
  their account.
- **Secrets and data stay out of the repository:** `~/.config/reclaw/enable-banking/` (key and app id) and
  `~/.local/state/reclaw/bank/bank.sqlite`, both readable by the owner only.

The redirect address, `https://bank.peterstorm.io/callback`, has no DNS record. The browser stops there
with the code in its address bar, and the user sends that address to chat. The code is useless without
the private key.

## Consequences

- Nothing is exposed to the internet, and no other app holds the data.
- "Who paid me?" cannot be answered in chat. The bank's app can.
- The user approves again about every 180 days. Reminders go out 14, 7, 3 and 1 days before.
- The ledger exists only on the homelab. Without a new approval the bank gives back about 90 days; how
  far back a new approval reaches is up to the bank.
- Jyske gives one text line per transaction and no counterparty, account or category. Payee names are cut
  out of that text, and a transfer between own accounts is recognised by an equal amount on the same day.

## Residual risk

- A payee's name is also text someone else chose. It takes a payment by the user to put it there.
- Chat has a shell and could read the ledger file itself. Nothing asks it to.

## Rejected alternatives

- **Actual Budget** (self-hosted, has Enable Banking sync). The user does not want a budgeting app, and
  its consents last 90 days.
- **An agent that fetches and summarises.** It would read every incoming text with a shell at hand.
- **A public callback endpoint.** It saves one paste every six months and exposes a service for it.
