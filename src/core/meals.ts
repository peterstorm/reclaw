// ─── Meals (functional core) ──────────────────────────────────────────────────
//
// A dish as the store sells it: the products to buy for a number of portions. What goes into the basket
// is decided here; the store's adapter only carries it out.

import { type StoreError, describeStoreError } from './groceries.js';
import type { Found } from './ingredients.js';
import type { IsoDate } from './iso-date.js';
import { parseRecipeUrl } from './recipe-sites.js';
import { type Result, err, ok } from './types.js';

export type Dish = {
  readonly id: string;
  readonly title: string;
  readonly popular: boolean;
};

export type StoreProduct = {
  readonly id: string;
  readonly name: string;
  readonly size: string;
  /** For one pack. */
  readonly hundredths: number;
  readonly available: boolean;
  readonly organic: boolean;
  /** A dried spice: a jar lasts for many meals, so it is probably at home. */
  readonly spice: boolean;
};

/** A product, and how many packs of it the dish needs. */
export type Packs = { readonly product: StoreProduct; readonly packs: number };

export type Ingredient = {
  readonly name: string;
  /** The store's own choice first. Empty: it sells none. */
  readonly choices: readonly Packs[];
  /** The store takes for granted that it is at home: salt, oil. */
  readonly basic: boolean;
  /** Why it is for the user to decide on and not bought unasked. Null: it is bought. */
  readonly leave: 'optional' | 'your choice' | null;
};

export type Recipe = {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly portions: number;
  /** Null: the store does not say. */
  readonly minutes: number | null;
  readonly ingredients: readonly Ingredient[];
};

export type Basket = {
  readonly lines: readonly {
    readonly productId: string;
    readonly name: string;
    readonly packs: number;
  }[];
  /** With delivery, bags and deposits. */
  readonly total: number;
  readonly products: number;
  readonly minimum: number;
  readonly url: string;
};

/** A time the store can still deliver at, in Danish local time. */
export type DeliverySlot = {
  readonly day: IsoDate;
  readonly from: number;
  readonly to: number;
  readonly hundredths: number;
  /** `2027-01-01T16:00`: the order must be placed before it. */
  readonly orderBefore: string;
};

/** Why a dish or the store could not be read. A recipe can also be on the page of another site. */
export type MealError =
  | StoreError
  | { readonly kind: 'no-page'; readonly url: string; readonly reason: string };

export const describeMealError = (error: MealError): string =>
  error.kind === 'no-page' ? `${error.url}: ${error.reason}` : describeStoreError('nemlig', error);

/** A store account that can suggest a meal and fill its basket. It has no way to order or to pay. */
export type MealStore = {
  /** `family`: only those the store calls family food. */
  readonly dishes: (
    shelf: string,
    whose: 'family' | 'all',
  ) => Promise<Result<readonly Dish[], StoreError>>;
  readonly recipe: (id: string, portions: number) => Promise<Result<Recipe, MealError>>;
  readonly search: (text: string) => Promise<Result<readonly Found[], StoreError>>;
  readonly slots: (days: number) => Promise<Result<readonly DeliverySlot[], StoreError>>;
  readonly basket: () => Promise<Result<Basket, StoreError>>;
  /** Set how many packs of a product the basket has, which a repeat leaves as it is. */
  readonly setPacks: (productId: string, packs: number) => Promise<Result<Basket, StoreError>>;
};

// ─── What to buy ──────────────────────────────────────────────────────────────

const spelled = (text: string): string => text.trim().toLowerCase();
const firstWord = (name: string): string => spelled(name).split(/[\s,(]+/)[0] ?? '';
export const costOf = ({ product, packs }: Packs): number => product.hundredths * packs;

/**
 * The store's own choice, or one of its alternatives when that is sold out or an organic one is wanted.
 * Its alternatives can be another thing (romaine for radicchio), so only one with the same first word counts.
 */
export const chosen = ({ choices }: Ingredient, organicFirst: boolean): Packs | null => {
  const [own] = choices;
  if (own === undefined) return null;
  const alike = choices.filter(
    ({ product }) => product.available && firstWord(product.name) === firstWord(own.product.name),
  );
  const usual = own.product.available ? own : (alike[0] ?? null);
  if (!organicFirst || usual?.product.organic) return usual;
  const organic = alike
    .filter(({ product }) => product.organic)
    .sort((a, b) => costOf(a) - costOf(b));
  return organic[0] ?? usual;
};

export type Wishes = {
  readonly organicFirst: boolean;
  /** Words that end the name of what is always at home, in small letters. */
  readonly atHome: readonly string[];
  /** Ingredients to buy although they are probably at home. */
  readonly buyAlso: readonly string[];
  /** Ingredients not to buy. */
  readonly leaveOut: readonly string[];
};

export type ShoppingList = {
  readonly buy: readonly Packs[];
  /** Left out, because it probably is. */
  readonly atHome: readonly string[];
  readonly leftOut: readonly string[];
  /** For the user to decide on, each with why. */
  readonly yours: readonly string[];
  /** The store has none today. */
  readonly unavailable: readonly string[];
};

/** By its whole name, or by a word of it: `ris` is `basmati ris`, and `løg` is not `hvidløg`. */
const isIn = (names: readonly string[], { name }: Ingredient): boolean =>
  names.some((wanted) => ` ${spelled(name)} `.includes(` ${spelled(wanted)} `));

/** Danish puts the kind last: `olie` is in `solsikkeolie`, and `sukker` is not what `sukkerærter` are. */
const isAtHome = ({ basic, name, choices }: Ingredient, atHome: readonly string[]): boolean => {
  const own = choices[0]?.product;
  if (basic || own?.spice) return true;
  // The recipe may call it `terning` where the product says `oksebouillon`.
  return spelled(`${name} ${own?.name ?? ''}`)
    .split(/[\s,()]+/)
    .some((word) => atHome.some((kind) => word.endsWith(kind)));
};

const unique = (names: readonly string[]): readonly string[] => [...new Set(names)];

/** One line per product. Two dishes that need it get the packs of both, which may be one too many. */
const together = (all: readonly Packs[]): readonly Packs[] =>
  [...Map.groupBy(all, ({ product }) => product.id).values()].flatMap((same) => {
    const [first] = same;
    return first === undefined
      ? []
      : [{ product: first.product, packs: same.reduce((sum, { packs }) => sum + packs, 0) }];
  });

/** What to buy for these dishes. A wish that names no ingredient of them is an error: it would be missed. */
export const shoppingList = (
  recipes: readonly Recipe[],
  { organicFirst, atHome: always, buyAlso, leaveOut }: Wishes,
): Result<ShoppingList, { readonly unknown: readonly string[] }> => {
  const all = recipes.flatMap(({ ingredients }) => ingredients);
  const unknown = [...buyAlso, ...leaveOut].filter(
    (name) => !all.some((ingredient) => isIn([name], ingredient)),
  );
  if (unknown.length > 0) return err({ unknown });
  const leftOut = all.filter((i) => isIn(leaveOut, i));
  const asked = all.filter((i) => !isIn(leaveOut, i) && !isIn(buyAlso, i));
  const atHome = asked.filter((i) => isAtHome(i, always));
  const yours = asked.filter((i) => i.leave !== null && !atHome.includes(i));
  const needed = all
    .filter((i) => ![leftOut, atHome, yours].some((others) => others.includes(i)))
    .map((i) => ({ name: i.name, packs: chosen(i, organicFirst) }));
  return ok({
    buy: together(needed.flatMap(({ packs }) => packs ?? [])),
    atHome: unique(atHome.map(({ name }) => name)),
    leftOut: unique(leftOut.map(({ name }) => name)),
    yours: unique(yours.map(({ name, leave }) => `${name} (${leave})`)),
    unavailable: unique(needed.filter(({ packs }) => packs === null).map(({ name }) => name)),
  });
};

export const listCost = ({ buy }: ShoppingList): number =>
  buy.reduce((sum, packs) => sum + costOf(packs), 0);

// ─── The basket ───────────────────────────────────────────────────────────────

const packsIn = ({ lines }: Pick<Basket, 'lines'>, productId: string): number =>
  lines.filter((line) => line.productId === productId).reduce((sum, { packs }) => sum + packs, 0);

/** So many packs of a product, by the store's number. */
export type Want = { readonly productId: string; readonly packs: number };

/** The products of a list and those beside it, one line per product. */
export const wantedPacks = (
  { buy }: Pick<ShoppingList, 'buy'>,
  products: readonly Want[],
): readonly Want[] => {
  const packs = new Map<string, number>();
  for (const want of [
    ...buy.map((b) => ({ productId: b.product.id, packs: b.packs })),
    ...products,
  ])
    packs.set(want.productId, (packs.get(want.productId) ?? 0) + want.packs);
  return [...packs].map(([productId, count]) => ({ productId, packs: count }));
};

/**
 * What has to change so that the basket has at least this much. Nothing is taken out, and what is there
 * already counts, so filling it twice is filling it once.
 */
export const missingFrom = (
  basket: Pick<Basket, 'lines'>,
  wanted: readonly Want[],
): readonly Want[] => wanted.filter(({ productId, packs }) => packsIn(basket, productId) < packs);

// ─── On the command line ──────────────────────────────────────────────────────

/**
 * `lasagne-1:8`, eight portions of a dish, `https://mummum.dk/lasagne/:8`, the same of a site that can be read, or
 * `5021:2`, two packs of a product. Null: it is none of them.
 */
export const parseCount = (
  text: string,
): { readonly id: string; readonly count: number } | null => {
  const [, named, count] = /^(\S+):([1-9]\d?)$/.exec(text) ?? [];
  if (named === undefined || count === undefined) return null;
  const id = /^[a-z0-9-]+$/.test(named) ? named : parseRecipeUrl(named);
  return id === null ? null : { id, count: Number(count) };
};
