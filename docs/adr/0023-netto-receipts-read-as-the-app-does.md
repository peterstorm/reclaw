# ADR 0023: Netto+ Receipts Are Read as the App Reads Them

- Status: Accepted
- Date: 2026-12-30
- Deciders: Reclaw maintainers

## Context

ADR 0022 reads what was bought at nemlig.com. Shops with a till are the other half of the food spending, and
the bank shows only their name and an amount. Netto's app, Netto+, keeps every receipt of a member with its
lines. It has no public API. Two open-source projects read the service behind the app, with a login at
Salling Group's own page.

## Decision

- **Netto is a second `Store`** of the grocery ledger. `src/core/netto.ts` parses, `src/infra/netto.ts` reads.
  The daily script and `scripts/groceries.ts` are the ones of ADR 0022.
- **The user logs in at Salling's page, in their own browser.** The command, run in a terminal, gives the
  address and takes back the one the browser ends on. Reclaw never sees the password. The code in that address
  is useless to anyone else: it needs the PKCE verifier, which exists only in the running command.
- **The session is one refresh token, and each is good for one renewal.** So a new one is saved the moment it
  arrives, before the receipts are asked for, and only one sync runs at a time, across processes. Access tokens
  are kept in memory only.
- **A login has ended when the token service says so, and not before.** A 401 right after a renewal is a
  refusal: forgetting the session would cost the user a login and mend nothing.
- **Requests say what they are.** They carry the two tokens and the name of the chain, and no made-up phone.
  The app's own secrets, which one of the projects published, are not used.
- **The day comes from the time of posting,** in `postingDate` or at the end of the receipt's id. `createdAt` is
  often empty, and was seen two days late.
- **A receipt is read once,** the day after the purchase. A till receipt does not change.
- **An answer without a receipt list is an error.** Netto sends exactly that, with status 200, to a stranger.

## Consequences

- Netto shows a receipt only for a purchase it can tie to the member: with Scan&Go or a registered payment card.
- Salling does not offer this access, and one of the projects holds that its terms forbid it. It can stop
  working any day, and in the worst case Salling could close the account. The user chose it knowing this.
- Netto names no shelf, so all its products are under one group, `Netto`.
- The meaning of a line's amount (`salesTotal`, else `salesPrice`) comes from others' descriptions. The first real
  receipts bear it out: what their products leave of the total fits the deposits.
- Bilka and Føtex use the same service under another tenant, and would be small additions.

## Rejected alternatives

- **The code through chat.** It is good for a short time, and chat may take longer.
- **Photos of paper receipts.** Work for the user on every purchase.
