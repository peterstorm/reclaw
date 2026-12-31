# ADR 0026: Food Prices Are Compared With What the User Pays

- Status: Accepted
- Date: 2026-12-30
- Deciders: Reclaw maintainers

## Context

The user wants to spend less on food. Three things existed side by side: food money from the bank (ADR 0021,
0025), receipts line by line from nemlig.com, Netto and Coop (ADR 0022 to 0024), and `discount-watch`, a model
that reported every price change of two drinks listings, two nappy packs and five ingredients at Prej, a Danish price
service.

- **A price change is not a saving.** Only the receipts know what the user usually pays.
- **An alert a day is an invitation to shop.** The bank shows that many small trips are the costly habit.
- **Products have no shared number.** Netto's receipts have barcodes. Coop's have a name, nemlig.com's its own number.
- **Prej's free plan has 200 requests a week** and shows a week of history. One request takes up to 500 products.
- **This repository is public,** and what a household eats is private.

## Decision

- **The user says what is followed,** in the vault note `personal/finance/grocery-watchlist.md`: shops, products with
  their numbers at Prej and their names on receipts, what is never to be suggested, and an optional weekly budget. It is
  parsed strictly, as the category note is. A receipt name under two products is an error, not a guess.
- **A good price is a fifth and two kroner a piece below usual.** Usual is the median of the last ten purchases in half a
  year. For what was never bought it is the median of what shops ask without an offer.
- **The daily check tells each good price once.** The day's prices are kept in a file of their own, and compared with the last
  day before. A retry on the same day says the same.
- **The Sunday message is the plan for the week:** the food money of the last seven days beside the weeks before, what is
  probably running low, and one shop. A second shop is named only when it saves 25 kr or has two missing things.
- **Running low is a pace, not a stock:** the pieces before the last purchase over the days they lasted. Three days of
  purchase are needed, and after three usual gaps without one the product counts as given up.
- **What is bought on three days and not in the note is named on Sunday,** for the user to follow or leave out.
- **Both are script bodies without a model.** `discount-watch` keeps the nappies, which need two more sources.

## Consequences

- Prej learns which products are followed. It gets no receipts, amounts or names.
- A purchase without a receipt, such as one without scanning Netto+, makes a product look low too early.
- A product of another size counts as it stands in the note: the price is per piece, not per litre.
- Coop's prices at Prej come from flyers only, so its shops are named less often than they deserve.
- Seven days of booking end on the Sunday itself. Purchases from Friday on are booked on Monday, so they are in the next
  message, and those of the weekend before are in this one (corrected with ADR 0035).

## Rejected alternatives

- **Following everything that is bought often without asking.** It would push snacks and carrier bags.
- **Matching products by name in code.** Wrong matches look like offers.
- **The cheapest shop for each product.** It is cheapest on paper and means five trips.
- **A daily shopping list.** It would add trips.
