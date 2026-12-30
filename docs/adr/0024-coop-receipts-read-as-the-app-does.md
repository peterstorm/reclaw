# ADR 0024: Coop Receipts Are Read as the App Reads Them

- Status: Accepted
- Date: 2026-12-30
- Deciders: Reclaw maintainers

## Context

ADR 0022 and 0023 read what was bought at nemlig.com and Netto. The user also shops at Coop: Kvickly,
SuperBrugsen, Brugsen and 365discount. Coop's app keeps the receipts of a member. It has no public API. One
open-source project, [thomas3650/coop](https://github.com/thomas3650/coop) (Apache-2.0), reads the service
behind the app and describes what it saw.

## Decision

- **Coop is a third `Store`** of the grocery ledger. `src/core/coop.ts` parses the login and the list,
  `src/core/coop-receipt.ts` a receipt, `src/infra/coop.ts` reads. The daily script and `scripts/groceries.ts` are
  the ones of ADR 0022.
- **The user logs in at Coop's page, in their own browser, and pastes three addresses.** Coop's login leaves for
  the app twice, for MitID and back, and a desktop browser cannot follow. The page to open next is named inside
  the address the browser stopped at, so the command reads it out. It gives out only pages of Coop's own login, and
  only in the login it started itself. Coop refuses programs on these pages, so code cannot walk them.
- **The login asks for the receipts only.** The app asks for 16 services. Coop's public app settings name one for
  receipts, and a stolen session should not open the others.
- **The session is the access token, the refresh token and the time they end.** Coop's access token is good for a
  week. So the first sync does not depend on a renewal, and a refused renewal costs nothing yet.
- **It is renewed once a day,** when it is more than half a day old, and saved the moment it arrives.
- **A login has ended when its week is over and the renewal is refused, and not before.** Coop was seen to refuse a
  good token and take it again the same day.
- **The receipt is an HTML page, and only its total and its table of items are read.** The page also names the
  member, the card and the shop's address. Those are not kept, and no error repeats them.
- **Nothing on the page is guessed.** An unknown kind of row, or products that miss the total by more than one
  krone, is an error. A smaller gap is Coop's own: its page shows discounts of an øre that the till never gave.
- **One receipt whose lines cannot be understood does not stop the others,** in any store. It is reported after
  they are read, and tried again at the next sync. An entry of the list that does not fit still stops that store: it
  means that the list has changed, and the store keeps the receipts until the reader is mended.
- **HTML is read by `src/core/html.ts`,** which holds what `mail-text.ts` already had for tags and entities, and a
  small tree. That is less than a parser library would bring into the service.

## Consequences

- Coop has a receipt only for a purchase it can tie to the member.
- Whether daily renewals carry a login past its first week is not known. If they do not, the user hears it once,
  and one new login fetches all that was missed: the list goes back five months or more.
- That a login for the receipts alone is enough was read from Coop's settings, not seen.
- A receipt that stays unreadable is reported by the daily run until the parser knows it.
- The page has no product number and no shelf. The name stands for the number, and all products are under one
  group, `Coop`.
- Coop does not offer this access. It can stop working any day, and Coop could object. The user chose it knowing
  this.

## Rejected alternatives

- **Asking for all that the app asks for.** Known to work, but it opens payment and member data for nothing.
- **A code shown on another device.** Coop's login refuses that flow for its app.
- **Passing as the app** in the name a request gives. Not needed so far.
