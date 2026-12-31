# Food plan: review remediation

- **Branch:** `feat/food-plan`
- **Scope:** the 45 files of the branch against `origin/main` (review run `food-plan-r1`, 7 reviewers, 3 verifiers)
- **Review run:** `.claude/reviews/review-and-fix-runs/food-plan-r1`
- **Policy publication:** run `food-plan-p1`, `dispositionDigest` `6992fac196c82a5b3d5c567fcce4a4d1cf79218cf1355ba56f7508dca6c9f92b`
- **Counts:** 48 findings, 3 critical (all upheld), 0 refuted, 45 advisories (43 accepted, 2 deferred)

## Surviving criticals (DECLARED)

| Finding | Status | Group |
|---|---|---|
| `silent-failure-hunter-1` | repaired | `group.unread-times` |
| `comment-analyzer-1` | repaired | `group.unread-times` |
| `silent-failure-hunter-2` | repaired | `group.store-failure` |

### `group.unread-times` (DECLARED)

- **Root cause:** the failed read of the delivery times was turned into an empty list, which the message words as no time left.
- **Invariant:** the message about a filled basket says that no time is left only when the times were read.
- **Siblings:** `src/orchestration/food-plan.ts` checked, not changed for this: the plan fails when the times cannot be read.
- **Check:** `project:tests`
- **Historical RED:** "does not call a time that could not be read a time that is not left" in
  `src/orchestration/food-desk.test.ts`.

### `group.store-failure` (DECLARED)

- **Root cause:** every refusal of a write to the basket was taken to be about the product.
- **Invariant:** only a refusal of the write itself that is about the product lets the filling go on; any other failure ends it,
  says what was added, and counts no dish as bought.
- **Siblings:** `src/infra/nemlig-meals.ts` repaired: it tells a declined product from a failure, and a refused form token
  from both.
- **Check:** `project:tests`
- **Historical RED:** "stops at HTTP 403, and says what was added" in `src/orchestration/food-plan.test.ts`.

## Found while testing the repair against nemlig.com

- `8 dl oksefond` was bought as eight boxes of concentrate. Stock that is sold by weight is one box.

## Advisories

- `code-reviewer-1` — **accepted**: Wine is a word that ends in `vin` and is not pork; tested with three kinds of pork and rice wine.
- `code-reviewer-2` — **accepted**: Words that end in the name of another thing (`gris`, `pålæg`, `karamel`, `hvidløg`) are not of that kind.
- `code-reviewer-3` — **accepted**: searchesFor also searches what the user asks to buy.
- `code-reviewer-4` — **accepted**: `peber` no longer matches `peberfrugt` or `peberrod`, and fresh herbs and chili are no spice.
- `code-reviewer-5` — **accepted**: A recipe carries its lines as written, and the note's words are looked for in them.
- `code-reviewer-6` — **accepted**: Same root cause as the critical about delivery times.
- `silent-failure-hunter-3` — **accepted**: A store that fails on the way gives a `partly` error that says how much was added.
- `silent-failure-hunter-4` — **accepted**: The address and the reason of a listing that cannot be read are logged.
- `silent-failure-hunter-5` — **accepted**: A dish that is left out is logged with the reason.
- `silent-failure-hunter-6` — **accepted**: An odd recipe is an error only when no recipe could be read.
- `silent-failure-hunter-7` — **accepted**: Lines and Recipes must be there, and may be null. A live basket has both.
- `pr-test-analyzer-1` — **accepted**: Three tests with two fitting products.
- `pr-test-analyzer-2` — **accepted**: Test that the plan passes over a dish of which too much is lacking.
- `pr-test-analyzer-3` — **accepted**: Test of a filled basket whose delivery times could not be read.
- `pr-test-analyzer-4` — **accepted**: Seven cases of adding up two lines.
- `type-design-analyzer-1` — **accepted**: searchesFor also searches what the user asks to buy, so an ingredient without choices was looked for.
- `type-design-analyzer-2` — **accepted**: An empty bullet is a problem with its line.
- `type-design-analyzer-3` — **accepted**: The limit holds for every way of counting, and for a division by zero.
- `type-design-analyzer-4` — **accepted**: parsePortions and parsePacks: an address is no product number.
- `type-design-analyzer-5` — **accepted**: The command carries the parsed request.
- `comment-analyzer-2` — **accepted**: Dots and slashes are no longer kept, and comment and ADR list what is.
- `comment-analyzer-3` — **accepted**: The comment says which one is kept.
- `comment-analyzer-4` — **accepted**: The limit now holds for all packs, as the comment says.
- `comment-analyzer-5` — **accepted**: Comment and ADR name the 3 kr per pack.
- `comment-analyzer-6` — **accepted**: The condition is now what the comment says: none could be read.
- `comment-analyzer-7` — **accepted**: Looking at the plan no longer records anything, and the docs say so.
- `comment-analyzer-8` — **accepted**: Reworded.
- `comment-analyzer-9` — **accepted**: Reworded, and tested with an equally narrow later time.
- `comment-analyzer-10` — **accepted**: Reworded.
- `comment-analyzer-11` — **accepted**: Reworded.
- `comment-analyzer-12` — **accepted**: SLOT_DAYS says why it is eight.
- `comment-analyzer-13` — **accepted**: The skill points to food-request.ts.
- `architecture-tech-lead-1` — **accepted**: The core gives the searches a page needs, and recipeOfPage takes their answers.
- `architecture-tech-lead-2` — **deferred**: What AddToBasket does to a product that is also in a whole recipe was not seen, and the user has no such recipe in the basket. A guess could buy too little instead. The answer lists what the basket has, and the ADR says it is unknown.
- `architecture-tech-lead-3` — **accepted**: A dish that the user names is priced and bought with a warning that names the words.
- `architecture-tech-lead-4` — **accepted**: Only the scheduled run records its suggestions.
- `architecture-tech-lead-5` — **accepted**: Same root cause as the critical about delivery times.
- `architecture-tech-lead-6` — **accepted**: The `partly` error carries what was added and why it stopped.
- `architecture-tech-lead-7` — **deferred**: Every address and number is now parsed at the two edges, so no wrong id reaches the store. A union for the id would change the port, the history and every fixture without a change for the user.
- `code-simplifier-1` — **accepted**: `failed` is used at every site.
- `code-simplifier-2` — **accepted**: describePlanFailure and describeFillError are shared by the bot, the script and the schedule.
- `code-simplifier-3` — **accepted**: deliveryFor, NO_TIME and SLOT_DAYS are shared.
- `code-simplifier-4` — **accepted**: fateOf gives each ingredient one place.
- `code-simplifier-5` — **accepted**: dishAt returns early.
- `code-simplifier-6` — **accepted**: openShelves is shared.

## Change gate exception

- `mutation`: `scripts/meals.ts` runs as a process of its own in `scripts/meals.test.ts`, so the gate finds no test that imports
  it. Done by hand: with `settings.ok` negated, that test file fails.

## Refuted findings

None.

## Validation

`npx tsc --noEmit`, `npx biome check .`, `npx vitest run`, `bun scripts/meals.ts plan` (reads only),
`loom helper change-check --base HEAD --fix`.
