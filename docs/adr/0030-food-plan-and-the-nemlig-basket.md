# ADR 0030: A Food Plan for the Weekend Fills the nemlig.com Basket

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers
- Amends: ADR 0022 ("only orders are read")

## Context

A meal box covers Monday to Thursday of the user's week. Friday is burgers, homemade or takeout. For Saturday and Sunday
the user wants one dish that is as good on the second day, delivered in time to cook it.

- **nemlig.com has recipes tied to its products.** Its website gets them, with packs for a number of portions,
  alternatives and today's prices, as JSON from a service that takes a token of the logged-in user.
- **The login of ADR 0022 is enough** for recipes, prices, delivery times and the basket.
- **Recipe sites give a list of ingredients, not products.** `2 løg` has to be matched to a product. Four Danish sites mark
  their recipes for programs (JSON-LD or microdata) and allow it in robots.txt: Valdemarsro, Mummum, Arla and Ullas
  Opskrifter. The user has bookmarks at two of them.
- **The order list, the basket and the payment are behind the same login.** A mistake here can cost money.

## Decision

- **Dishes come from three places, one each: nemlig.com, the user's bookmarks and the four sites.** When one gives none,
  nemlig.com fills its place. A site that cannot be read is named in the message and never stops the plan. The leftovers come from six of its shelves (stews, bakes, lasagne, soup and the like),
  only what it calls family food. The burgers are those of its burger shelf that have beef.
- **A script body suggests three dishes and a burger on Thursday at 09:00,** with prices, links and delivery times. No model
  takes part. It reads only. A delivery on Friday afternoon has to be ordered by Thursday at midnight.
- **Only that message counts as a suggestion.** Looking at the plan with `/food` or `meals.ts plan` changes nothing, so it
  shows what Thursday will.
- **What comes up is a rotation,** one dish a shelf and popular ones first, mixed anew each week. A dish that was put in the
  basket rests six weeks, and one that was only suggested two.
- **Ingredients are matched by rules in code, and what is not sure is left out and named.** The thing has to be an early word
  of the product, and a product that is prepared, of another colour or on another shelf (cold cuts, soda) is not it. Of
  those that fit, the lowest cost for the whole amount wins, counting 3 kr extra for every pack. The tables were made with 25 recipes of the four sites and
  nemlig.com's own answers. A dish with more than two things missing is not suggested.
- **Only those four hosts are ever fetched,** over https and without following a redirect. Which dishes last two days is read
  from the address of the page. Of a title only letters, digits and `,'&-` are kept, at most 60: the text is a stranger's, and
  without `.` and `/` there is no address in it.
- **The user chooses by answering, and the bot reads the answer itself.** `1 and B`, `2 without ris` and `3 not organic` are
  read against the message they reply to, which has the dish, the portions and the address, so nothing is kept in
  between. Only then is the basket written to. `/food` gives the plan now, prices a recipe by its link or shows the
  basket. No model takes part; any other reply goes to chat. The user authorised filling the basket on 2026-12-31.
- **There is no code that orders, pays or picks a delivery time.** The adapter has one call that writes, which sets how many
  packs of a product the basket has. The user does the rest at the address in the answer.
- **Filling means "at least".** What the user put in stays, nothing is taken out, and a repeat adds nothing. Every recipe is
  read before the first write. What the basket has less of than was asked for is reported, from a fresh look at the basket.
- **A product that the store declines is not a store that fails.** Only HTTP 400, 404, 409 and 422 on the write itself are
  about the product, and then the others still go in. Anything else stops the filling, says how much was added before, and
  counts no dish as bought. So does an answer that declines all of several products. Delivery times that could not be
  read are told as that, and not as none being left.
- **Salt, spices and what the vault note has at home are not bought, but named.** The note
  `<vault>/personal/recipes/food-plan.md` also says for how many, what is never eaten and whether organic comes first. It is parsed
  strictly: an allergy with a typo stops the plan. What is never eaten is looked for in the ingredients as they were
  written. A dish that has it is not suggested; one that the user names is priced and bought, with a warning.
- **A basket without a user means that the login has ended.** nemlig.com then gives a stranger's basket and no refusal.
  A refused token, on the other hand, says nothing about the login.
- **The cookies of the login go to the website only.** Its services get the token, which is good for minutes.

## Consequences

- The addresses are nemlig.com's own and can change any day. The plan then fails and says so.
- An organic product replaces the usual one only when its name begins with the same word, so some are missed. The message has
  the price without organic beside it.
- Adding a second dish later can count a shared product, such as onions, as already there. Both dishes in one command add up.
- Changing one's mind about a dish means emptying the basket on the website.
- A recipe on any other site can still be cooked: chat reads the page and finds the products with `meals.ts search`.
- The matching knows the words it was taught. A new spelling ends as "not at nemlig.com", and a wrong product shows in the
  answer, which lists each one with its price. A cut for a stew (`oksebov`) becomes the store's beef in cubes.
- What a write does to a product that is also in a whole recipe of the basket was not seen. The answer lists what the
  basket has.
- A page that does not say for how many it is, is taken to be for four.
- A run takes about a minute: every ingredient of a site's recipe is a search, one a second.

## Rejected alternatives

- **An existing tool for nemlig baskets** (handle-mcp). It would hold a second login for what the first one can do.
- **Filling the basket on Thursday without asking.** Most weeks it would be the wrong dish.
- **nemlig.com's own "food for several days" filter.** It has three dishes.
- **A model that plans the week.** The rules are few, and a price or a pack made up by a model costs money.
- **A model that matches ingredients.** It would read text of strangers and be asked again for the same onions each week.
