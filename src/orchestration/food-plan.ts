// The food plan: dishes from the store in, a suggestion out; and the chosen dishes into the basket.

import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import type { DishHistory } from '../core/dish-history.js';
import {
  type FoodPlanError,
  type FoodPlanSettings,
  describeFoodPlanError,
} from '../core/food-plan-note.js';
import {
  BURGER_SHELF,
  LEFTOVER_SHELVES,
  SUGGESTED,
  type Shelf,
  WEEKEND_DAYS,
  foodPlanMessage,
  fridayFrom,
  isCalledBurger,
  isForUs,
  isOfBeef,
  rotation,
} from '../core/food-plan.js';
import { type StoreError, describeStoreError } from '../core/groceries.js';
import type { GroceryLedger } from '../core/grocery-ports.js';
import {
  type Basket,
  type Dish,
  type MealStore,
  type Recipe,
  type ShoppingList,
  type Want,
  type Wishes,
  missingFrom,
  shoppingList,
  wantedPacks,
} from '../core/meals.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import { type Result, err, ok } from '../core/types.js';

export type MealPorts = {
  readonly ledger: Pick<GroceryLedger, 'login' | 'saveLogin' | 'endLogin' | 'claimSync'>;
  readonly connect: (session: string, renewed: (session: string) => void) => MealStore;
  readonly now: () => Date;
};

/** Visit the store with the login of the receipts, alone: a sync could otherwise overwrite the session. */
export const atStore = async <T>(
  { ledger, connect, now }: MealPorts,
  work: (store: MealStore) => Promise<Result<T, StoreError>>,
): Promise<Result<T, StoreError>> => {
  const release = ledger.claimSync();
  if (release === null) return err({ kind: 'busy' });
  try {
    const login = ledger.login('nemlig');
    if (login.kind !== 'active') return err({ kind: 'login-ended' });
    const done = await work(
      connect(login.session, (session) => ledger.saveLogin('nemlig', session)),
    );
    if (!done.ok && done.error.kind === 'login-ended') ledger.endLogin('nemlig', now());
    return done;
  } finally {
    release();
  }
};

// ─── Suggest ──────────────────────────────────────────────────────────────────

const openBurgers = async (store: MealStore): Promise<Result<Shelf, StoreError>> => {
  const dishes = await store.dishes(BURGER_SHELF, 'all');
  return dishes.ok
    ? ok({ name: BURGER_SHELF, dishes: dishes.value.filter(isCalledBurger) })
    : dishes;
};

const openLeftovers = async (store: MealStore): Promise<Result<readonly Shelf[], StoreError>> => {
  const shelves: Shelf[] = [];
  for (const name of LEFTOVER_SHELVES) {
    const dishes = await store.dishes(name, 'family');
    if (!dishes.ok) return dishes;
    shelves.push({ name, dishes: dishes.value });
  }
  return ok(shelves);
};

/** Every dish and burger there is to choose from, for a user who wants another one. */
export const allDishes = (ports: MealPorts): Promise<Result<readonly Shelf[], StoreError>> =>
  atStore(ports, async (store) => {
    const leftovers = await openLeftovers(store);
    if (!leftovers.ok) return leftovers;
    const burgers = await openBurgers(store);
    return burgers.ok ? ok([...leftovers.value, burgers.value]) : burgers;
  });

/** So many recipes are opened at most to find some that the household eats. */
const MOST_OPENED = 8;

/** The first dishes that fit, opened one at a time. */
const openDishes = async (
  store: MealStore,
  dishes: readonly Dish[],
  { wanted, portions }: { readonly wanted: number; readonly portions: number },
  fits: (recipe: Recipe) => boolean,
): Promise<Result<readonly Recipe[], StoreError>> => {
  const recipes: Recipe[] = [];
  let odd: StoreError | null = null;
  for (const { id } of dishes.slice(0, MOST_OPENED)) {
    if (recipes.length === wanted) break;
    const recipe = await store.recipe(id, portions);
    if (recipe.ok) {
      if (fits(recipe.value)) recipes.push(recipe.value);
    }
    // One odd recipe must not keep the others out.
    else if (recipe.error.kind === 'unreadable') odd = recipe.error;
    else return recipe;
  }
  // When none could be read, it is the store that changed.
  return recipes.length === 0 && odd !== null ? err(odd) : ok(recipes);
};

/** Danish local time as the store writes a deadline: `2027-01-01T09:00`. */
const localTime = (now: Date): string =>
  now.toLocaleString('sv-SE', { timeZone: BANK_TIME_ZONE }).slice(0, 16).replace(' ', 'T');

export type FoodPlanPorts = MealPorts & {
  readonly history: Pick<DishHistory, 'before' | 'remember'>;
  readonly readSettings: () => Promise<Result<FoodPlanSettings, FoodPlanError>>;
};

/** This week's suggestion, or why there is none. */
const planWeek = async (
  { history, now, ...ports }: Omit<FoodPlanPorts, 'readSettings'>,
  settings: FoodPlanSettings,
): Promise<Result<string, StoreError>> => {
  const today = localDate(now(), BANK_TIME_ZONE);
  const friday = fridayFrom(today);
  const past = history.before(today);
  return atStore({ ...ports, now }, async (store) => {
    const shelves = await openLeftovers(store);
    if (!shelves.ok) return shelves;
    const burgerShelf = await openBurgers(store);
    if (!burgerShelf.ok) return burgerShelf;
    const { people } = settings;
    const dishes = await openDishes(
      store,
      rotation(shelves.value, past, friday),
      { wanted: SUGGESTED, portions: people * WEEKEND_DAYS },
      (recipe) => isForUs(recipe, settings),
    );
    if (!dishes.ok) return dishes;
    const burgers = await openDishes(
      store,
      rotation([burgerShelf.value], past, friday),
      { wanted: 1, portions: people },
      (recipe) => isOfBeef(recipe) && isForUs(recipe, settings),
    );
    if (!burgers.ok) return burgers;
    // Up to and with Saturday, from a Saturday on for the week after.
    const slots = await store.slots(8);
    if (!slots.ok) return slots;
    const basket = await store.basket();
    if (!basket.ok) return basket;
    for (const { id } of [...dishes.value, ...burgers.value])
      history.remember({ id, day: today, kind: 'suggested' });
    return ok(
      foodPlanMessage({
        friday,
        now: localTime(now()),
        settings,
        burgers: burgers.value[0] ?? null,
        dishes: dishes.value,
        slots: slots.value,
        minimum: basket.value.minimum,
      }),
    );
  });
};

/** What the user is told, whether from the schedule or from chat. */
export const suggestFoodPlan = async ({
  readSettings,
  ...ports
}: FoodPlanPorts): Promise<
  Result<string, StoreError | { readonly kind: 'note'; readonly reason: string }>
> => {
  const settings = await readSettings();
  return settings.ok
    ? planWeek(ports, settings.value)
    : err({ kind: 'note', reason: describeFoodPlanError(settings.error) });
};

/** The scheduled run. What only the user can mend is a message; the rest throws, for a retry. */
export const runFoodPlan = async (ports: FoodPlanPorts): Promise<ScriptOutcome> => {
  const plan = await suggestFoodPlan(ports);
  if (plan.ok) return { kind: 'message', text: plan.value };
  const { error } = plan;
  if (error.kind === 'note' || error.kind === 'login-ended') {
    const reason = error.kind === 'note' ? error.reason : describeStoreError('nemlig', error);
    return { kind: 'message', text: `🍲 No food plan: ${reason}` };
  }
  throw new Error(describeStoreError('nemlig', error));
};

// ─── Fill the basket ──────────────────────────────────────────────────────────

export type Order = {
  readonly recipes: readonly { readonly id: string; readonly portions: number }[];
  /** Products that belong to no recipe. */
  readonly products: readonly Want[];
  readonly wishes: Wishes;
};

export type Filled = {
  readonly list: ShoppingList;
  readonly basket: Basket;
  /** What the basket has less of than was asked for: sold out, or a limit per customer. */
  readonly short: readonly Want[];
};

type FillError = StoreError | { readonly kind: 'unknown-wish'; readonly names: readonly string[] };

/**
 * Fill the basket so that it has at least what these dishes need. What the user put there stays. Nothing is
 * written before every recipe is read, and a repeat adds nothing.
 */
export const fillBasket = async (
  { history, ...ports }: MealPorts & { readonly history: Pick<DishHistory, 'remember'> },
  { recipes, products, wishes }: Order,
): Promise<Result<Filled, FillError>> => {
  const today = localDate(ports.now(), BANK_TIME_ZONE);
  const filled = await atStore(
    ports,
    async (store): Promise<Result<Result<Filled, FillError>, StoreError>> => {
      const read: Recipe[] = [];
      for (const { id, portions } of recipes) {
        const recipe = await store.recipe(id, portions);
        if (!recipe.ok) return recipe;
        read.push(recipe.value);
      }
      const list = shoppingList(read, wishes);
      if (!list.ok) return ok(err({ kind: 'unknown-wish', names: list.error.unknown }));
      const before = await store.basket();
      if (!before.ok) return before;
      const wanted = wantedPacks(list.value, products);
      let basket = before.value;
      for (const { productId, packs } of missingFrom(before.value, wanted)) {
        const changed = await store.setPacks(productId, packs);
        if (changed.ok) basket = changed.value;
        // One product that nemlig refuses must not leave the others out: it is told as short.
        else if (changed.error.kind !== 'refused') return changed;
      }
      for (const { id } of read) history.remember({ id, day: today, kind: 'bought' });
      return ok(ok({ list: list.value, basket, short: missingFrom(basket, wanted) }));
    },
  );
  return filled.ok ? filled.value : filled;
};
