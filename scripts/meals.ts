#!/usr/bin/env bun
/**
 * meals (I/O shell): suggest dishes, price them at nemlig.com, and fill the basket there.
 *
 *   bun scripts/meals.ts plan                      the message that food-plan.yaml sends on Thursday
 *   bun scripts/meals.ts dishes                    every dish to choose from, per shelf
 *   bun scripts/meals.ts recipe <id>:<portions>    what a dish needs, with today's prices
 *   bun scripts/meals.ts search <text>             products by name, with today's prices
 *   bun scripts/meals.ts slots                     delivery times of the next eight days
 *   bun scripts/meals.ts basket                    what the basket has now
 *   bun scripts/meals.ts fill --recipe <id>:<portions> … [--product <number>:<packs> …]
 *                             [--buy-also <ingredient> …] [--leave-out <ingredient> …]
 *
 * `fill` makes sure that the basket has at least what is asked for. It takes nothing out, and a repeat adds
 * nothing. No command here can order, pay or choose a delivery time: the user does that at the address in
 * the answer. The login is the one of `groceries.ts login nemlig`.
 *
 * Prints JSON; `plan` prints the message. Exit 1 with the reason on stderr.
 */

import { parseArgs } from 'node:util';
import { formatAmount } from '../src/core/bank.js';
import { describeFoodPlanError } from '../src/core/food-plan-note.js';
import { type StoreError, describeStoreError } from '../src/core/groceries.js';
import {
  type Basket,
  type MealStore,
  type Packs,
  type StoreProduct,
  type Want,
  type Wishes,
  costOf,
  listCost,
  parseCount,
  shoppingList,
} from '../src/core/meals.js';
import type { Result } from '../src/core/types.js';
import { DISH_HISTORY_PATH, openDishHistory } from '../src/infra/dish-history.js';
import { readFoodPlanNote } from '../src/infra/food-plan-note.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../src/infra/grocery-ledger.js';
import { DEFAULT_VAULT_ROOT } from '../src/infra/learning-vault.js';
import { connectMeals } from '../src/infra/stores.js';
import { allDishes, atStore, fillBasket, suggestFoodPlan } from '../src/orchestration/food-plan.js';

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

const ledger = openGroceryLedger(GROCERY_LEDGER_PATH);
const ports = { ledger, connect: connectMeals, now: () => new Date() };

const read = async <T>(work: (store: MealStore) => Promise<Result<T, StoreError>>): Promise<T> => {
  const answer = await atStore(ports, work);
  return answer.ok ? answer.value : fail(describeStoreError('nemlig', answer.error));
};
const counted = (text: string | undefined) => parseCount(text ?? '') ?? fail(USAGE);

const wishes = async (): Promise<Wishes> => {
  const settings = await readFoodPlanNote(DEFAULT_VAULT_ROOT);
  if (!settings.ok) return fail(describeFoodPlanError(settings.error));
  return {
    organicFirst: settings.value.organicFirst,
    atHome: settings.value.atHome,
    buyAlso: values['buy-also'],
    leaveOut: values['leave-out'],
  };
};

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
      const history = openDishHistory(DISH_HISTORY_PATH);
      const readSettings = () => readFoodPlanNote(DEFAULT_VAULT_ROOT);
      const plan = await suggestFoodPlan({ ...ports, history, readSettings });
      history.close();
      if (plan.ok) process.stdout.write(`${plan.value}\n`);
      else
        fail(
          plan.error.kind === 'note' ? plan.error.reason : describeStoreError('nemlig', plan.error),
        );
    },
  ],
  [
    'dishes',
    async () => {
      const shelves = await allDishes(ports);
      print(shelves.ok ? shelves.value : fail(describeStoreError('nemlig', shelves.error)));
    },
  ],
  [
    'recipe',
    async () => {
      const { id, count } = counted(words[0]);
      const wanted = await wishes();
      const recipe = await read((store) => store.recipe(id, count));
      const list = shoppingList([recipe], wanted);
      if (!list.ok) return fail(`not in this dish: ${list.error.unknown.join(', ')}`);
      print({
        title: recipe.title,
        url: recipe.url,
        portions: recipe.portions,
        minutes: recipe.minutes,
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
      print((await read((store) => store.search(text))).map(shownProduct));
    },
  ],
  [
    'slots',
    async () => {
      const slots = await read((store) => store.slots(8));
      print(slots.map(({ hundredths, ...slot }) => ({ ...slot, price: kroner(hundredths) })));
    },
  ],
  ['basket', async () => print(shownBasket(await read((store) => store.basket())))],
  [
    'fill',
    async () => {
      const recipes = values.recipe.map(counted).map(({ id, count }) => ({ id, portions: count }));
      const products = values.product
        .map(counted)
        .map(({ id, count }): Want => ({ productId: id, packs: count }));
      if (recipes.length + products.length === 0) return fail(USAGE);
      const history = openDishHistory(DISH_HISTORY_PATH);
      const filled = await fillBasket(
        { ...ports, history },
        { recipes, products, wishes: await wishes() },
      );
      history.close();
      if (!filled.ok)
        return fail(
          filled.error.kind === 'unknown-wish'
            ? `not in these dishes: ${filled.error.names.join(', ')}`
            : describeStoreError('nemlig', filled.error),
        );
      const { list, basket, short } = filled.value;
      print({
        needed: list.buy.map(shownPacks),
        atHome: list.atHome,
        leftOut: list.leftOut,
        unavailable: list.unavailable,
        short,
        basket: shownBasket(basket),
      });
    },
  ],
]);

await (COMMANDS.get(command) ?? (async () => fail(USAGE)))();
