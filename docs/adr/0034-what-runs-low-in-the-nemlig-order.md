# ADR 0034: What Runs Low Goes into the Same nemlig.com Order

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers
- Amends: ADR 0026 (running low is only told on Sunday), ADR 0030 (only dishes go into the basket)

## Context

The household goes shopping more often than it would like, and each trip ends with more than was on the list. The food plan
already leads to a delivery each week. That order often lacks something to reach nemlig.com's minimum of 500 kr. What runs
low is known from the receipts (ADR 0026), but only for the shops of the Sunday message.

## Decision

- **The food plan has a part with the followed products that run low,** by the same rule as the Sunday message: used up
  within a week at the usual pace, and enough for a week. It has the price at nemlig.com today beside what is usually paid.
- **The user chooses with the same reply.** `low` takes all of it, `1, B and low` with dishes, `low without cola` leaves one
  out, and `1 with cola` takes one. The lines are read back from the message, so what goes into the basket is what the user
  saw. No model takes part.
- **The number of a product comes from the watchlist note or from an earlier order.** A line `- nemlig.com: 12345` under a
  product is its number there; the first such line is what is ordered. Without one, the newest order that had the product
  by its name on the receipt gives it. A product with neither is named and not guessed at: the user confirms it once.
- **An order counts as a purchase by the same number,** so what came with it does not run low the next week.
- **The price is looked up by searching for the number,** which gives that product. No other address of the store is used.
- **It does not stop the plan.** When the note has a mistake or is missing, or the store cannot be asked, the message says that,
  and why. It does not say that nothing runs low. Two failures are about more than this part and are told as for the
  rest of the plan: a login that ended, and a vault that cannot be read, which is tried again.
- **A number that nemlig.com does not know is told as that,** with the number, and not as sold out.
- **The message says what each dish comes to with the burgers and what runs low,** next to the minimum order.

## Consequences

- Filling still means "at least" (ADR 0030). Chosen in one reply, the carrots of a dish and those that run low add up. Chosen
  later, those in the basket already count, and fewer are added.
- "Organic only" is kept by the note: a number is only there because the user agreed to that product.
- One pack at nemlig.com is taken to be one piece on the receipts, so a number has to be of the same size.
- An order that is not delivered yet is no receipt. Asked in between, its products are still offered.
- At most ten products are priced, those that run out first. Of the others the first six are named and the rest counted. More would take longer, a second each, and
  could split the message, which a reply can then no longer be read against. For that reason a list of names has six at most.
- A word in a wish that names both an ingredient and such a product is about both.

## Rejected alternatives

- **A new kind of line for the number.** Receipts of nemlig.com have the same number, and a line for a name on a receipt
  already takes one.
- **Choosing the product by searching for its name.** The first answer is often another size or not organic.
- **Working out what runs low again when the user replies.** The basket could then have something the message did not show.
- **Filling up to the minimum with what does not run low.** It would buy to save a delivery that costs less.
