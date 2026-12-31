// The food plan: dishes from the store in, a suggestion out; and the chosen dishes into the basket.

import { match } from 'ts-pattern';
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
  SLOT_DAYS,
  SUGGESTED,
  type Shelf,
  type Suggestion,
  WEEKEND_DAYS,
  foodPlanMessage,
  fridayFrom,
  isCalledBurger,
  isOfBeef,
  isSold,
  notForUsIn,
  rotation,
} from '../core/food-plan.js';
import type { StoreError } from '../core/groceries.js';
import type { GroceryLedger } from '../core/grocery-ports.js';
import {
  type Watchlist,
  type WatchlistError,
  describeWatchlistError,
} from '../core/grocery-watchlist.js';
import type { IsoDate } from '../core/iso-date.js';
import {
  type Basket,
  type Dish,
  type Extra,
  type MealError,
  type MealStore,
  type Recipe,
  type ShoppingList,
  type StoreProduct,
  type Want,
  type Wishes,
  describeMealError,
  missingFrom,
  shoppingList,
  wantedPacks,
} from '../core/meals.js';
import { type ReadPage, bookmarkedDishes } from '../core/recipe-sites.js';
import { type LowNeeds, type RunningLow, lowAtStore, lowNeeds } from '../core/running-low.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import { plural } from '../core/spending.js';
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

/** The shelves of the store that the plan chooses from. */
const openShelves = async (
  store: MealStore,
): Promise<
  Result<{ readonly leftovers: readonly Shelf[]; readonly burgers: Shelf }, StoreError>
> => {
  const leftovers: Shelf[] = [];
  for (const name of LEFTOVER_SHELVES) {
    const dishes = await store.dishes(name, 'family');
    if (!dishes.ok) return dishes;
    leftovers.push({ name, dishes: dishes.value });
  }
  const burgers = await openBurgers(store);
  return burgers.ok ? ok({ leftovers, burgers: burgers.value }) : burgers;
};

/** Every dish and burger there is to choose from, for a user who wants another one. */
export const allDishes = (ports: MealPorts): Promise<Result<readonly Shelf[], StoreError>> =>
  atStore(ports, async (store) => {
    const shelves = await openShelves(store);
    return shelves.ok ? ok([...shelves.value.leftovers, shelves.value.burgers]) : shelves;
  });

/** So many recipes are opened at most to find some that the household eats. */
const MOST_OPENED = 8;
/** Of a recipe on a page every ingredient is searched, which takes a quarter of a minute. */
const MOST_PAGES = 3;

/** The first dishes that fit, opened one at a time. An error when none could be read, and not when none fits. */
const openDishes = async (
  store: MealStore,
  dishes: readonly Dish[],
  { wanted, portions }: { readonly wanted: number; readonly portions: number },
  fits: (recipe: Recipe) => boolean,
): Promise<Result<readonly Recipe[], MealError>> => {
  const recipes: Recipe[] = [];
  let odd: MealError | null = null;
  let anyRead = false;
  for (const { id } of dishes.slice(0, MOST_OPENED)) {
    if (recipes.length === wanted) break;
    const recipe = await store.recipe(id, portions);
    if (recipe.ok) {
      anyRead = true;
      if (fits(recipe.value)) recipes.push(recipe.value);
    }
    // One odd recipe must not keep the others out.
    else if (recipe.error.kind === 'unreadable' || recipe.error.kind === 'no-page') {
      odd = recipe.error;
      console.warn(`[food-plan] dish ${id} left out: ${describeMealError(odd)}`);
    } else return recipe;
  }
  // Every one of them odd: the store or the site is built differently now.
  return odd !== null && !anyRead ? err(odd) : ok(recipes);
};

/** Danish local time as the store writes a deadline: `2027-01-01T09:00`. */
export const localTime = (now: Date): string =>
  now.toLocaleString('sv-SE', { timeZone: BANK_TIME_ZONE }).slice(0, 16).replace(' ', 'T');

export type FoodPlanPorts = MealPorts & {
  readonly ledger: Pick<GroceryLedger, 'receipts'>;
  readonly readWatchlist: () => Promise<Result<Watchlist, WatchlistError>>;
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

/**
 * What of it the store has today, by its numbers. A search that fails costs this part only: the dishes are read by then.
 * But a login that ended is told as that.
 */
const priceLow = async (
  store: MealStore,
  needs: Result<LowNeeds, WatchlistError>,
  basket: Basket,
): Promise<Result<RunningLow, StoreError>> => {
  if (!needs.ok) return ok({ kind: 'unread', reason: describeWatchlistError(needs.error) });
  const products: StoreProduct[] = [];
  for (const { productId } of needs.value.numbered) {
    const found = await store.search(productId);
    if (!found.ok)
      return found.error.kind === 'login-ended'
        ? found
        : ok({ kind: 'unread', reason: describeMealError(found.error) });
    products.push(...found.value.map(({ product }) => product));
  }
  return ok(lowAtStore(needs.value, products, basket));
};

const readNeeds = async (
  { readWatchlist, ledger }: Pick<FoodPlanPorts, 'readWatchlist' | 'ledger'>,
  day: IsoDate,
): Promise<Result<LowNeeds, WatchlistError>> => {
  const watchlist = await readWatchlist();
  return watchlist.ok ? ok(lowNeeds(watchlist.value, ledger.receipts(), day)) : watchlist;
};

/** What to tell the user, and which dishes that names. */
export type WeekPlan = { readonly text: string; readonly dishes: readonly string[] };

const isForUs = (recipe: Recipe, settings: FoodPlanSettings): boolean =>
  notForUsIn(recipe, settings).length === 0;

/** This week's suggestion, or why there is none. It only reads. */
const planWeek = async (
  { history, now, readBookmarks, ...ports }: Omit<FoodPlanPorts, 'readSettings'>,
  settings: FoodPlanSettings,
): Promise<Result<WeekPlan, MealError>> => {
  const today = localDate(now(), BANK_TIME_ZONE);
  const friday = fridayFrom(today);
  const past = history.before(today);
  const bookmarks = bookmarkedDishes((await readBookmarks()) ?? '');
  const sites = await readSiteDishes(ports.readPage);
  const needs = await readNeeds(ports, today);
  const isBookmark = ({ id }: Dish): boolean => bookmarks.some((dish) => dish.id === id);
  return atStore({ ...ports, now }, async (store): Promise<Result<WeekPlan, MealError>> => {
    const shelves = await openShelves(store);
    if (!shelves.ok) return shelves;
    const weekend = await openWeekend(
      store,
      {
        store: rotation(shelves.value.leftovers, past, friday),
        bookmarks: rotation([{ name: BOOKMARKS, dishes: bookmarks }], past, friday),
        sites: rotation(sites.shelves, past, friday).filter((dish) => !isBookmark(dish)),
      },
      settings.people * WEEKEND_DAYS,
      (recipe) => isForUs(recipe, settings) && isSold(recipe, settings),
    );
    if (!weekend.ok) return weekend;
    const { dishes, unread } = weekend.value;
    const burgers = await openDishes(
      store,
      rotation([shelves.value.burgers], past, friday),
      { wanted: 1, portions: settings.people },
      (recipe) => isOfBeef(recipe) && isForUs(recipe, settings),
    );
    if (!burgers.ok) return burgers;
    const slots = await store.slots(SLOT_DAYS);
    if (!slots.ok) return slots;
    const basket = await store.basket();
    if (!basket.ok) return basket;
    const low = await priceLow(store, needs, basket.value);
    if (!low.ok) return low;
    return ok({
      dishes: [...dishes.map(({ recipe }) => recipe), ...burgers.value].map(({ id }) => id),
      text: foodPlanMessage({
        friday,
        now: localTime(now()),
        settings,
        burgers: burgers.value[0] ?? null,
        dishes,
        unread: [...sites.unread, ...unread],
        low: low.value,
        slots: slots.value,
        minimum: basket.value.minimum,
      }),
    });
  });
};

export type FoodPlanFailure = MealError | { readonly kind: 'note'; readonly reason: string };

export const describePlanFailure = (failure: FoodPlanFailure): string =>
  failure.kind === 'note' ? failure.reason : describeMealError(failure);

/**
 * What the user is told, whether from the schedule or from chat. A look at the plan does not count as suggesting its
 * dishes: they would then be the last to come up on Thursday.
 */
export const suggestFoodPlan = async ({
  readSettings,
  ...ports
}: FoodPlanPorts): Promise<Result<WeekPlan, FoodPlanFailure>> => {
  const settings = await readSettings();
  return settings.ok
    ? planWeek(ports, settings.value)
    : err({ kind: 'note', reason: describeFoodPlanError(settings.error) });
};

/** The scheduled run. What only the user can mend is a message; the rest throws, for a retry. */
export const runFoodPlan = async (ports: FoodPlanPorts): Promise<ScriptOutcome> => {
  const plan = await suggestFoodPlan(ports);
  if (plan.ok) {
    const day = localDate(ports.now(), BANK_TIME_ZONE);
    for (const id of plan.value.dishes) ports.history.remember({ id, day, kind: 'suggested' });
    return { kind: 'message', text: plan.value.text };
  }
  const reason = describePlanFailure(plan.error);
  if (plan.error.kind === 'note' || plan.error.kind === 'login-ended')
    return { kind: 'message', text: `🍲 No food plan: ${reason}` };
  throw new Error(reason);
};

// ─── Fill the basket ──────────────────────────────────────────────────────────

export type Order = {
  readonly recipes: readonly { readonly id: string; readonly portions: number }[];
  /** What comes along, by a name that a wish can leave out. */
  readonly beside: readonly Extra[];
  /** By number alone. */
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
  | { readonly kind: 'unknown-wish'; readonly names: readonly string[] }
  /** The store failed when some of it was in the basket. */
  | { readonly kind: 'partly'; readonly added: number; readonly error: StoreError };

export const describeFillError = (error: FillError): string =>
  match(error)
    .with(
      { kind: 'unknown-wish' },
      ({ names }) => `nothing of it is called ${names.join(', ')}. Nothing was added.`,
    )
    .with(
      { kind: 'partly' },
      ({ added, error: cause }) =>
        `${plural(added, 'product was', 'products were')} added before it failed. Send your choice again for the rest: nothing is added twice. The reason: ${describeMealError(cause)}`,
    )
    .otherwise(describeMealError);

/** Give the basket what it lacks, one product at a time. One that the store does not give must not leave the others out. */
const putIn = async (
  store: MealStore,
  before: Basket,
  wanted: readonly Want[],
): Promise<Result<Basket, FillError>> => {
  const missing = missingFrom(before, wanted);
  if (missing.length === 0) return ok(before);
  let added = 0;
  let declined: number | null = null;
  const failed = (error: StoreError): Result<never, FillError> =>
    err(added === 0 ? error : { kind: 'partly', added, error });
  for (const { productId, packs } of missing) {
    const answer = await store.setPacks(productId, packs);
    if (!answer.ok) return failed(answer.error);
    if (answer.value.kind === 'set') added += 1;
    else declined = answer.value.status;
  }
  // Not one of all that is wanted: that is about the request, and not about the products.
  if (declined !== null && added === 0 && wanted.length > 1 && missing.length === wanted.length)
    return failed({ kind: 'refused', status: declined });
  const after = await store.basket();
  return after.ok ? after : failed(after.error);
};

/**
 * Fill the basket so that it has at least what these dishes need and what comes along. What the user put there stays. Nothing is
 * written before every recipe is read, and a repeat adds nothing.
 */
export const fillBasket = async (
  { history, ...ports }: MealPorts & { readonly history: Pick<DishHistory, 'remember'> },
  { recipes, beside, products, wishes }: Order,
): Promise<Result<Filled, FillError>> => {
  const today = localDate(ports.now(), BANK_TIME_ZONE);
  return atStore(ports, async (store): Promise<Result<Filled, FillError>> => {
    const read: Recipe[] = [];
    for (const { id, portions } of recipes) {
      const recipe = await store.recipe(id, portions, wishes.buyAlso);
      if (!recipe.ok) return recipe;
      read.push(recipe.value);
    }
    const list = shoppingList(read, wishes, beside);
    if (!list.ok) return err({ kind: 'unknown-wish', names: list.error.unknown });
    const before = await store.basket();
    if (!before.ok) return before;
    const wanted = wantedPacks(list.value, products);
    const after = await putIn(store, before.value, wanted);
    if (!after.ok) return after;
    const basket = after.value;
    for (const { id } of read) history.remember({ id, day: today, kind: 'bought' });
    return ok({ recipes: read, list: list.value, basket, short: missingFrom(basket, wanted) });
  });
};
