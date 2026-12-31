// ─── The food plan (functional core) ──────────────────────────────────────────
//
// The Thursday message: burgers for Friday, one dish that lasts Saturday and Sunday, and when to have it
// delivered. Which dishes come up is a rotation, so that a retry says the same.

import type { FoodPlanSettings } from './food-plan-note.js';
import { addDays } from './household-supply.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';
import { type DeliverySlot, type Dish, type Recipe, listCost, shoppingList } from './meals.js';
import { hash53Hex } from './short-hash.js';
import { kroner } from './spending.js';

/** The store's shelves with dishes that are as good on the second day. */
export const LEFTOVER_SHELVES = [
  'gryderetter',
  'simreretter',
  'mad-i-fad',
  'lasagne',
  'one-pot',
  'suppe',
] as const;
/** Also has sandwiches, and burgers of anything. */
export const BURGER_SHELF = 'burger';
export const SUGGESTED = 3;
/** One dish, eaten on Saturday and on Sunday. */
export const WEEKEND_DAYS = 2;

/** How long a dish stays away: longer when it was cooked than when it was only suggested. */
const REST_DAYS = { bought: 42, suggested: 14 } as const;

export type PastDish = {
  readonly id: string;
  readonly day: IsoDate;
  readonly kind: keyof typeof REST_DAYS;
};

export type Shelf = { readonly name: string; readonly dishes: readonly Dish[] };

const FRIDAY = 5;
const weekday = (day: IsoDate): number => new Date(`${day}T00:00:00Z`).getUTCDay();

/** This day, if it is a Friday, or the next one. */
export const fridayFrom = (day: IsoDate): IsoDate => addDays(day, (FRIDAY - weekday(day) + 7) % 7);

const by =
  <T>(key: (item: T) => string) =>
  (a: T, b: T): number => {
    const [x, y] = [key(a), key(b)];
    return x < y ? -1 : x > y ? 1 : 0;
  };

/** The first of every shelf, then the second of every shelf, and so on. */
const interleaved = (shelves: readonly Shelf[]): readonly Dish[] => {
  const longest = Math.max(0, ...shelves.map(({ dishes }) => dishes.length));
  return Array.from({ length: longest }, (_, at) =>
    shelves.flatMap(({ dishes }) => dishes[at] ?? []),
  ).flat();
};

/**
 * Every dish in the order it should be offered: one of each shelf first, so that the choice is between
 * different kinds of food, and on a shelf the popular ones first. What was had lately comes last. The order
 * is the same for a whole day, so a retry says the same, and another one each week.
 */
export const rotation = (
  shelves: readonly Shelf[],
  past: readonly PastDish[],
  friday: IsoDate,
): readonly Dish[] => {
  const order = (name: string): string => hash53Hex(`${friday}|${name}`);
  const resting = new Set(
    past.filter(({ day, kind }) => addDays(day, REST_DAYS[kind]) > friday).map(({ id }) => id),
  );
  const mixed = shelves
    .map(({ name, dishes }) => ({
      name,
      dishes: [...dishes].sort(by(({ id, popular }) => `${popular ? 0 : 1}${order(id)}`)),
    }))
    .sort(by(({ name }) => order(name)));
  const offered = interleaved(mixed);
  const inOrder = [
    ...offered.filter(({ id }) => !resting.has(id)),
    ...offered.filter(({ id }) => resting.has(id)),
  ];
  // A dish can be on two shelves.
  return inOrder.filter(({ id }, at) => inOrder.findIndex((other) => other.id === id) === at);
};

/** Whether the household eats it, by the words in its note. */
export const isForUs = (
  { title, ingredients }: Pick<Recipe, 'title' | 'ingredients'>,
  { notForUs }: Pick<FoodPlanSettings, 'notForUs'>,
): boolean => {
  const texts = [title, ...ingredients.map(({ name }) => name)].map((text) => text.toLowerCase());
  return !notForUs.some((word) => texts.some((text) => text.includes(word)));
};

/** Without the one for Halloween, which looks like a spider. */
export const isCalledBurger = ({ title }: Dish): boolean =>
  /burger|sliders/i.test(title) && !/edderkop/i.test(title);
export const isOfBeef = ({ ingredients }: Pick<Recipe, 'ingredients'>): boolean =>
  ingredients.some(({ name }) => /oksekød|okseb[øo]f/i.test(name));

// ─── Delivery ─────────────────────────────────────────────────────────────────

type Hours = { readonly from: number; readonly to: number };
/** In time to cook burgers, and with somebody at home. */
const FRIDAY_HOURS: Hours = { from: 12, to: 18 };
/** In time to cook on Saturday. */
const SATURDAY_HOURS: Hours = { from: 8, to: 16 };

/** The cheapest time within these hours that can still be ordered; of equal ones the shortest wait. */
export const bestSlot = (
  slots: readonly DeliverySlot[],
  day: IsoDate,
  hours: Hours,
  /** Danish local time, as `orderBefore` is. */
  now: string,
): DeliverySlot | null =>
  slots
    .filter((s) => s.day === day && s.from >= hours.from && s.to <= hours.to && s.orderBefore > now)
    .sort(
      (a, b) => a.hundredths - b.hundredths || a.to - a.from - (b.to - b.from) || a.from - b.from,
    )[0] ?? null;

const dayName = (day: string): string =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });

/** Midnight belongs to the evening before it: "before Friday 00:00" is read as Friday evening. */
const deadline = (at: string): string => {
  const day = isoDateSchema.parse(at.slice(0, 10));
  const time = at.slice(11, 16);
  return time === '00:00'
    ? `${dayName(addDays(day, -1))} at midnight`
    : `${dayName(day)} at ${time}`;
};

const slotLine = ({ day, from, to, hundredths, orderBefore }: DeliverySlot): string =>
  `${dayName(day)} ${from}-${to}, ${kroner(hundredths)}, order by ${deadline(orderBefore)}`;

// ─── The message ──────────────────────────────────────────────────────────────

export type FoodPlan = {
  readonly friday: IsoDate;
  readonly now: string;
  readonly settings: FoodPlanSettings;
  /** Null: none could be found. */
  readonly burgers: Recipe | null;
  readonly dishes: readonly Recipe[];
  readonly slots: readonly DeliverySlot[];
  /** The store delivers nothing below it. */
  readonly minimum: number;
};

/** What the products cost, without what is probably at home. */
const priceOf = (
  recipe: Recipe,
  { organicFirst, atHome }: Pick<FoodPlanSettings, 'organicFirst' | 'atHome'>,
): number => {
  const list = shoppingList([recipe], { organicFirst, atHome, buyAlso: [], leaveOut: [] });
  // unread-failure: without wishes there is none that could be unknown
  return list.ok ? listCost(list.value) : 0;
};

const recipeLine = (recipe: Recipe, settings: FoodPlanSettings): string => {
  const price = priceOf(recipe, settings);
  const plain = priceOf(recipe, { ...settings, organicFirst: false });
  const cheaper = kroner(plain) === kroner(price) ? '' : `, ${kroner(plain)} not organic`;
  const time = recipe.minutes === null ? '' : `${recipe.minutes} min, `;
  return `${recipe.title.trim()}: ${time}about ${kroner(price)} for ${recipe.portions} portions${cheaper}\n   ${recipe.url}`;
};

export const foodPlanMessage = ({
  friday,
  now,
  settings,
  burgers,
  dishes,
  slots,
  minimum,
}: FoodPlan): string => {
  const onFriday = bestSlot(slots, friday, FRIDAY_HOURS, now);
  const onSaturday = bestSlot(slots, addDays(friday, 1), SATURDAY_HOURS, now);
  return [
    '🍲 One dish for Saturday and Sunday',
    ...(dishes.length === 0 ? ['None of the dishes fits what your note leaves out.'] : []),
    ...dishes.map((dish, i) => `${i + 1}. ${recipeLine(dish, settings)}`),
    ...(burgers === null
      ? []
      : [
          '',
          '🍔 Burgers on Friday, if you make them yourselves',
          `B. ${recipeLine(burgers, settings)}`,
        ]),
    '',
    '🚚 Delivery',
    ...(onFriday === null ? [] : [`• With burgers: ${slotLine(onFriday)}`]),
    ...(onSaturday === null ? [] : [`• Without: ${slotLine(onSaturday)}`]),
    ...(onFriday === null && onSaturday === null
      ? ['• nemlig.com has no time left that fits.']
      : []),
    `• nemlig.com delivers from ${kroner(minimum)} of products.`,
    '',
    'Reply with a number, and B if you want the burgers. I fill the basket and send the link; you choose the time and pay. Spices and what your note has at home are not in the prices.',
  ].join('\n');
};
