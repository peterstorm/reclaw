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
  type Suggestion,
  WEEKEND_DAYS,
  foodPlanMessage,
  fridayFrom,
  isCalledBurger,
  isForUs,
  isOfBeef,
  isSold,
  rotation,
} from '../core/food-plan.js';
import type { StoreError } from '../core/groceries.js';
import type { GroceryLedger } from '../core/grocery-ports.js';
import {
  type Basket,
  type Dish,
  type MealError,
  type MealStore,
  type Recipe,
  type ShoppingList,
  type Want,
  type Wishes,
  describeMealError,
  missingFrom,
  shoppingList,
  wantedPacks,
} from '../core/meals.js';
import { type ReadPage, bookmarkedDishes } from '../core/recipe-sites.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import { type Result, err, ok } from '../core/types.js';
import { readSiteDishes, withSites } from './site-recipes.js';

export type MealPorts = {
  readonly ledger: Pick<GroceryLedger, 'login' | 'saveLogin' | 'endLogin' | 'claimSync'>;
  readonly connect: (session: string, renewed: (session: string) => void) => MealStore;
  readonly readPage: ReadPage;
  readonly now: () => Date;
};

/** Visit the store with the login of the receipts, alone: a sync could otherwise overwrite the session. */
export const atStore = async <T, E extends { readonly kind: string }>(
  { ledger, connect, readPage, now }: MealPorts,
  work: (store: MealStore) => Promise<Result<T, E>>,
): Promise<Result<T, E | StoreError>> => {
  const release = ledger.claimSync();
  if (release === null) return err({ kind: 'busy' });
  try {
    const login = ledger.login('nemlig');
    if (login.kind !== 'active') return err({ kind: 'login-ended' });
    const store = connect(login.session, (session) => ledger.saveLogin('nemlig', session));
    const done = await work(withSites(store, readPage));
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
/** Of a recipe on a page every ingredient is searched, which takes a quarter of a minute. */
const MOST_PAGES = 3;

/** The first dishes that fit, opened one at a time. */
const openDishes = async (
  store: MealStore,
  dishes: readonly Dish[],
  { wanted, portions }: { readonly wanted: number; readonly portions: number },
  fits: (recipe: Recipe) => boolean,
): Promise<Result<readonly Recipe[], MealError>> => {
  const recipes: Recipe[] = [];
  let odd: MealError | null = null;
  for (const { id } of dishes.slice(0, MOST_OPENED)) {
    if (recipes.length === wanted) break;
    const recipe = await store.recipe(id, portions);
    if (recipe.ok) {
      if (fits(recipe.value)) recipes.push(recipe.value);
    }
    // One odd recipe must not keep the others out.
    else if (recipe.error.kind === 'unreadable' || recipe.error.kind === 'no-page')
      odd = recipe.error;
    else return recipe;
  }
  // When none could be read, it is the store that changed.
  return recipes.length === 0 && odd !== null ? err(odd) : ok(recipes);
};

/** Danish local time as the store writes a deadline: `2027-01-01T09:00`. */
export const localTime = (now: Date): string =>
  now.toLocaleString('sv-SE', { timeZone: BANK_TIME_ZONE }).slice(0, 16).replace(' ', 'T');

export type FoodPlanPorts = MealPorts & {
  readonly history: Pick<DishHistory, 'before' | 'remember'>;
  readonly readSettings: () => Promise<Result<FoodPlanSettings, FoodPlanError>>;
  /** The user's note with recipe bookmarks. Null: there is none. */
  readonly readBookmarks: () => Promise<string | null>;
};

const BOOKMARKS = 'your bookmarks';

/** One dish of each: the store, the user's bookmarks and the recipe sites. The store fills up what they leave. */
const openWeekend = async (
  store: MealStore,
  from: {
    readonly store: readonly Dish[];
    readonly bookmarks: readonly Dish[];
    readonly sites: readonly Dish[];
  },
  portions: number,
  fits: (recipe: Recipe) => boolean,
): Promise<
  Result<{ readonly dishes: readonly Suggestion[]; readonly unread: readonly string[] }, MealError>
> => {
  const unread: string[] = [];
  /** What a page does wrong costs its own dish only. */
  const openPage = async (
    dishes: readonly Dish[],
    name: string,
  ): Promise<Result<readonly Recipe[], MealError>> => {
    const opened = await openDishes(
      store,
      dishes.slice(0, MOST_PAGES),
      { wanted: 1, portions },
      fits,
    );
    if (opened.ok || opened.error.kind !== 'no-page') return opened;
    unread.push(name);
    return ok([]);
  };
  const bookmarked = await openPage(from.bookmarks, BOOKMARKS);
  if (!bookmarked.ok) return bookmarked;
  const elsewhere = await openPage(from.sites, 'the recipe sites');
  if (!elsewhere.ok) return elsewhere;
  const wanted = SUGGESTED - bookmarked.value.length - elsewhere.value.length;
  const own = await openDishes(store, from.store, { wanted, portions }, fits);
  if (!own.ok) return own;
  return ok({
    dishes: [
      ...own.value.map((recipe) => ({ recipe, bookmarked: false })),
      ...bookmarked.value.map((recipe) => ({ recipe, bookmarked: true })),
      ...elsewhere.value.map((recipe) => ({ recipe, bookmarked: false })),
    ],
    unread,
  });
};

/** This week's suggestion, or why there is none. */
const planWeek = async (
  { history, now, readBookmarks, ...ports }: Omit<FoodPlanPorts, 'readSettings'>,
  settings: FoodPlanSettings,
): Promise<Result<string, MealError>> => {
  const today = localDate(now(), BANK_TIME_ZONE);
  const friday = fridayFrom(today);
  const past = history.before(today);
  const bookmarks = bookmarkedDishes((await readBookmarks()) ?? '');
  const sites = await readSiteDishes(ports.readPage);
  const isBookmark = ({ id }: Dish): boolean => bookmarks.some((dish) => dish.id === id);
  return atStore({ ...ports, now }, async (store): Promise<Result<string, MealError>> => {
    const shelves = await openLeftovers(store);
    if (!shelves.ok) return shelves;
    const burgerShelf = await openBurgers(store);
    if (!burgerShelf.ok) return burgerShelf;
    const { people } = settings;
    const weekend = await openWeekend(
      store,
      {
        store: rotation(shelves.value, past, friday),
        bookmarks: rotation([{ name: BOOKMARKS, dishes: bookmarks }], past, friday),
        sites: rotation(sites.shelves, past, friday).filter((dish) => !isBookmark(dish)),
      },
      people * WEEKEND_DAYS,
      (recipe) => isForUs(recipe, settings) && isSold(recipe, settings),
    );
    if (!weekend.ok) return weekend;
    const { dishes, unread } = weekend.value;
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
    for (const { id } of [...dishes.map(({ recipe }) => recipe), ...burgers.value])
      history.remember({ id, day: today, kind: 'suggested' });
    return ok(
      foodPlanMessage({
        friday,
        now: localTime(now()),
        settings,
        burgers: burgers.value[0] ?? null,
        dishes,
        unread: [...sites.unread, ...unread],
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
  Result<string, MealError | { readonly kind: 'note'; readonly reason: string }>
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
    const reason = error.kind === 'note' ? error.reason : describeMealError(error);
    return { kind: 'message', text: `🍲 No food plan: ${reason}` };
  }
  throw new Error(describeMealError(error));
};

// ─── Fill the basket ──────────────────────────────────────────────────────────

export type Order = {
  readonly recipes: readonly { readonly id: string; readonly portions: number }[];
  /** Products that belong to no recipe. */
  readonly products: readonly Want[];
  readonly wishes: Wishes;
};

export type Filled = {
  readonly recipes: readonly Recipe[];
  readonly list: ShoppingList;
  readonly basket: Basket;
  /** What the basket has less of than was asked for: sold out, or a limit per customer. */
  readonly short: readonly Want[];
};

export type FillError =
  | MealError
  | { readonly kind: 'unknown-wish'; readonly names: readonly string[] };

/**
 * Fill the basket so that it has at least what these dishes need. What the user put there stays. Nothing is
 * written before every recipe is read, and a repeat adds nothing.
 */
export const fillBasket = async (
  { history, ...ports }: MealPorts & { readonly history: Pick<DishHistory, 'remember'> },
  { recipes, products, wishes }: Order,
): Promise<Result<Filled, FillError>> => {
  const today = localDate(ports.now(), BANK_TIME_ZONE);
  return atStore(ports, async (store): Promise<Result<Filled, FillError>> => {
    const read: Recipe[] = [];
    for (const { id, portions } of recipes) {
      const recipe = await store.recipe(id, portions);
      if (!recipe.ok) return recipe;
      read.push(recipe.value);
    }
    const list = shoppingList(read, wishes);
    if (!list.ok) return err({ kind: 'unknown-wish', names: list.error.unknown });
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
    return ok({ recipes: read, list: list.value, basket, short: missingFrom(basket, wanted) });
  });
};
