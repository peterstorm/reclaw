# ADR 0030: A Food Plan for the Weekend Fills the nemlig.com Basket

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers
- Amends: ADR 0022 ("only orders are read")

## Context

A meal box covers the first days of the user's week. Friday is burgers, homemade or takeout. For Saturday and Sunday
the user wants one dish that is as good on the second day, delivered in time to cook it.

- **nemlig.com has recipes tied to its products.** Its website gets them, with packs for a number of portions,
  alternatives and today's prices, as JSON from a service that takes a token of the logged-in user.
- **The login of ADR 0022 is enough** for recipes, prices, delivery times and the basket.
- **Recipe sites give a list of ingredients, not products.** Matching `2 løg` to a product is guesswork.
- **The order list, the basket and the payment are behind the same login.** A mistake here can cost money.

## Decision

- **Dishes come from nemlig.com.** The leftovers come from six of its shelves (stews, bakes, lasagne, soup and the like),
  only what it calls family food. The burgers are those of its burger shelf that have beef.
- **A script body suggests three dishes and a burger on Thursday at 09:00,** with prices, links and delivery times. No model
  takes part. It reads only. A delivery on Friday afternoon has to be ordered by Thursday at midnight.
- **What comes up is a rotation,** one dish a shelf and popular ones first, mixed anew each week. A dish that was put in the
  basket rests six weeks, and one that was only suggested two.
- **The user chooses by answering,** and only then does `scripts/meals.ts fill` write to the basket. The user
  authorised this on 2026-12-31.
- **There is no code that orders, pays or picks a delivery time.** The adapter has one call that writes, which sets how many
  packs of a product the basket has. The user does the rest at the address in the answer.
- **Filling means "at least".** What the user put in stays, nothing is taken out, and a repeat adds nothing. Every recipe is
  read before the first write. What the basket has less of than was asked for is reported.
- **Salt, spices and what the vault note has at home are not bought, but named.** The note
  `personal/recipes/food-plan.md` also says for how many, what is never eaten and whether organic comes first. It is parsed
  strictly: an allergy with a typo stops the plan.
- **A basket without a user means that the login has ended.** nemlig.com then gives a stranger's basket and no refusal.
  A refused token, on the other hand, says nothing about the login.
- **The cookies of the login go to the website only.** Its services get the token, which is good for minutes.

## Consequences

- The addresses are nemlig.com's own and can change any day. The plan then fails and says so.
- An organic product replaces the usual one only when its name begins with the same word, so some are missed. The message has
  the price without organic beside it.
- Adding a second dish later can count a shared product, such as onions, as already there. Both dishes in one command add up.
- Changing one's mind about a dish means emptying the basket on the website.
- Recipes elsewhere can still be cooked: chat reads the page and finds the products with `meals.ts search`.

## Rejected alternatives

- **An existing tool for nemlig baskets** (handle-mcp). It would hold a second login for what the first one can do.
- **Filling the basket on Thursday without asking.** Most weeks it would be the wrong dish.
- **nemlig.com's own "food for several days" filter.** It has three dishes.
- **A model that plans the week.** The rules are few, and a price or a pack made up by a model costs money.
