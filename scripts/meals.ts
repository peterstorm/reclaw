#!/usr/bin/env bun
/**
 * meals (I/O shell): suggest dishes, price them at nemlig.com, and fill the basket there.
 *
 *   bun scripts/meals.ts plan                      the message that food-plan.yaml sends on Thursday; it changes nothing
 *   bun scripts/meals.ts dishes                    every dish to choose from, per shelf
 *   bun scripts/meals.ts recipe <id>:<portions>    what a dish needs, with today's prices
 *   bun scripts/meals.ts search <text>             products by name, with today's prices
 *   bun scripts/meals.ts slots                     delivery times of the next eight days
 *   bun scripts/meals.ts basket                    what the basket has now
 *   bun scripts/meals.ts fill --recipe <id>:<portions> … [--product <number>:<packs> …]
 *                             [--buy-also <ingredient> …] [--leave-out <ingredient> …]
 *
 * A recipe is one of nemlig.com by its number, or of a site that can be read by its address.
 *
 * `fill` makes sure that the basket has at least what is asked for. It takes nothing out, and a repeat adds
 * nothing. No command here can order, pay or choose a delivery time: the user does that at the address in
 * the answer. The login is the one of `groceries.ts login nemlig`.
 *
 * Prints JSON; `plan` prints the message. Exit 1 with the reason on stderr.
 */

import { parseArgs } from 'node:util';
import { formatAmount } from '../src/core/bank.js';
import { type FoodPlanSettings, describeFoodPlanError } from '../src/core/food-plan-note.js';
import { SLOT_DAYS, notForUsIn } from '../src/core/food-plan.js';
import {
  type Basket,
  type MealError,
  type MealStore,
  type Packs,
  type StoreProduct,
  type Wishes,
  costOf,
  describeMealError,
  listCost,
  parsePacks,
  parsePortions,
  shoppingList,
} from '../src/core/meals.js';
import type { Result } from '../src/core/types.js';
import { withFoodPorts } from '../src/infra/food-ports.js';
import {
  allDishes,
  atStore,
  describeFillError,
  describePlanFailure,
  fillBasket,
  suggestFoodPlan,
} from '../src/orchestration/food-plan.js';

const USAGE =
  'usage: meals.ts plan | dishes | recipe <id>:<portions> | search <text> | slots | basket | fill --recipe <id>:<portions> … [--product <number>:<packs> …] [--buy-also <ingredient> …] [--leave-out <ingredient> …]';

const fail = (reason: string): never => {
  process.stderr.write(`meals: ${reason}\n`);
  process.exit(1);
};
const print = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};
const kroner = (hundredths: number): string => formatAmount(hundredths, 'DKK');

const many = { type: 'string', multiple: true, default: [] as string[] } as const;
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { recipe: many, product: many, 'buy-also': many, 'leave-out': many },
});
const [command, ...words] = positionals;

const read = async <T>(work: (store: MealStore) => Promise<Result<T, MealError>>): Promise<T> => {
  const answer = await withFoodPorts((ports) => atStore(ports, work));
  return answer.ok ? answer.value : fail(describeMealError(answer.error));
};
const dishOf = (text: string | undefined) => parsePortions(text ?? '') ?? fail(USAGE);

const readSettings = async (): Promise<FoodPlanSettings> => {
  const settings = await withFoodPorts((ports) => ports.readSettings());
  return settings.ok ? settings.value : fail(describeFoodPlanError(settings.error));
};
const wishesOf = ({ organicFirst, atHome }: FoodPlanSettings): Wishes => ({
  organicFirst,
  atHome,
  buyAlso: values['buy-also'],
  leaveOut: values['leave-out'],
});

const shownProduct = ({ id, name, size, hundredths, available }: StoreProduct) => ({
  id,
  name,
  size,
  price: kroner(hundredths),
  ...(available ? {} : { available }),
});
const shownPacks = (packs: Packs) => ({
  ...shownProduct(packs.product),
  packs: packs.packs,
  cost: kroner(costOf(packs)),
});
const shownBasket = ({ lines, products, total, minimum, url }: Basket) => ({
  lines,
  products: kroner(products),
  withDelivery: kroner(total),
  missingToMinimum: products >= minimum ? null : kroner(minimum - products),
  url,
});

/** One entry per command in USAGE. */
const COMMANDS = new Map<string | undefined, () => Promise<void>>([
  [
    'plan',
    async () => {
      const plan = await withFoodPorts(suggestFoodPlan);
      if (plan.ok) process.stdout.write(`${plan.value.text}\n`);
      else fail(describePlanFailure(plan.error));
    },
  ],
  [
    'dishes',
    async () => {
      const shelves = await withFoodPorts(allDishes);
      print(shelves.ok ? shelves.value : fail(describeMealError(shelves.error)));
    },
  ],
  [
    'recipe',
    async () => {
      const { id, portions } = dishOf(words[0]);
      const settings = await readSettings();
      const wishes = wishesOf(settings);
      const recipe = await read((store) => store.recipe(id, portions, wishes.buyAlso));
      const list = shoppingList([recipe], wishes);
      if (!list.ok) return fail(`not in this dish: ${list.error.unknown.join(', ')}`);
      print({
        title: recipe.title,
        url: recipe.url,
        portions: recipe.portions,
        minutes: recipe.minutes,
        notForUs: notForUsIn(recipe, settings),
        cost: kroner(listCost(list.value)),
        ...list.value,
        buy: list.value.buy.map(shownPacks),
      });
    },
  ],
  [
    'search',
    async () => {
      const text = words.join(' ').trim();
      if (text === '') return fail(USAGE);
      print(
        (await read((store) => store.search(text))).map(({ product }) => shownProduct(product)),
      );
    },
  ],
  [
    'slots',
    async () => {
      const slots = await read((store) => store.slots(SLOT_DAYS));
      print(slots.map(({ hundredths, ...slot }) => ({ ...slot, price: kroner(hundredths) })));
    },
  ],
  ['basket', async () => print(shownBasket(await read((store) => store.basket())))],
  [
    'fill',
    async () => {
      const recipes = values.recipe.map(dishOf);
      const products = values.product
        .map((text) => parsePacks(text) ?? fail(USAGE))
        .map((want) => ({ ...want, name: want.productId, atStore: '' }));
      if (recipes.length + products.length === 0) return fail(USAGE);
      const settings = await readSettings();
      const order = { recipes, beside: products, wishes: wishesOf(settings) };
      const filled = await withFoodPorts((ports) => fillBasket(ports, order));
      if (!filled.ok) return fail(describeFillError(filled.error));
      const { recipes: read, list, basket, short } = filled.value;
      print({
        notForUs: read.flatMap((recipe) => notForUsIn(recipe, settings)),
        needed: list.buy.map(shownPacks),
        atHome: list.atHome,
        leftOut: list.leftOut,
        yours: list.yours,
        unavailable: list.unavailable,
        short,
        basket: shownBasket(basket),
      });
    },
  ],
]);

await (COMMANDS.get(command) ?? (async () => fail(USAGE)))();
