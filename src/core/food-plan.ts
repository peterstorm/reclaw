// ─── The food plan (functional core) ──────────────────────────────────────────
//
// The Thursday message: burgers for Friday, one dish that lasts Saturday and Sunday, and when to have it
// delivered. Which dishes come up is a rotation, so that a retry says the same.

import type { FoodPlanSettings } from './food-plan-note.js';
import { addDays } from './household-supply.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';
import {
  type DeliverySlot,
  type Dish,
  type Recipe,
  type ShoppingList,
  listCost,
  shoppingList,
} from './meals.js';
import { LOW, type RunningLow, hasLow, lowCost, lowLines } from './running-low.js';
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
/** The sign of the burgers in the message. */
export const BURGERS = 'B';
/** One dish, eaten on Saturday and on Sunday. */
export const WEEKEND_DAYS = 2;

/** How long a dish stays away: longer when it was cooked than when it was only suggested. */
const REST_DAYS = { bought: 42, suggested: 14 } as const;

export type PastDish = {
  readonly id: string;
  readonly day: IsoDate;
  readonly kind: keyof typeof REST_DAYS;
};

/** More than this to find elsewhere, and it is no dish to suggest. */
const MOST_NOT_SOLD = 2;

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

/** The words of the household's note that the dish has in its name or its ingredients, as they were written. */
export const notForUsIn = (
  { title, written, ingredients }: Pick<Recipe, 'title' | 'written' | 'ingredients'>,
  { notForUs }: Pick<FoodPlanSettings, 'notForUs'>,
): readonly string[] => {
  const texts = [title, ...written, ...ingredients.map(({ name }) => name)].map((text) =>
    text.toLowerCase(),
  );
  return notForUs.filter((word) => texts.some((text) => text.includes(word)));
};

/** Whether the store sells about all of it. */
export const isSold = (recipe: Recipe, settings: PriceSettings): boolean =>
  listFor(recipe, settings).unavailable.length <= MOST_NOT_SOLD;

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

/** The cheapest time within these hours that can still be ordered; of equally cheap ones the narrowest, then the earliest. */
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

/** The times of so many days are read: with a Saturday today, the one a week later is among them. */
export const SLOT_DAYS = 8;
export const NO_TIME = 'nemlig.com has no time left that fits.';

/** When to have it brought: on Friday when the burgers are in it, and else on Saturday. */
export const deliveryFor = (
  slots: readonly DeliverySlot[],
  friday: IsoDate,
  now: string,
  { withBurgers }: { readonly withBurgers: boolean },
): DeliverySlot | null =>
  withBurgers
    ? bestSlot(slots, friday, FRIDAY_HOURS, now)
    : bestSlot(slots, addDays(friday, 1), SATURDAY_HOURS, now);

const dayName = (day: string): string =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });

/** `Friday 00:00` is written as "Thursday at midnight": it would be taken for Friday evening. */
const deadline = (at: string): string => {
  const day = isoDateSchema.parse(at.slice(0, 10));
  const time = at.slice(11, 16);
  return time === '00:00'
    ? `${dayName(addDays(day, -1))} at midnight`
    : `${dayName(day)} at ${time}`;
};

export const slotLine = ({ day, from, to, hundredths, orderBefore }: DeliverySlot): string =>
  `${dayName(day)} ${from}-${to}, ${kroner(hundredths)}, order by ${deadline(orderBefore)}`;

// ─── The message ──────────────────────────────────────────────────────────────

export type Suggestion = { readonly recipe: Recipe; readonly bookmarked: boolean };

export type FoodPlan = {
  readonly friday: IsoDate;
  readonly now: string;
  readonly settings: FoodPlanSettings;
  /** Null: none could be found. */
  readonly burgers: Recipe | null;
  readonly dishes: readonly Suggestion[];
  /** What could not be asked for dishes this time. */
  readonly unread: readonly string[];
  readonly low: RunningLow;
  readonly slots: readonly DeliverySlot[];
  /** The store delivers nothing below it. */
  readonly minimum: number;
};

type PriceSettings = Pick<FoodPlanSettings, 'organicFirst' | 'atHome'>;

/** What to buy for it when the user wishes nothing special. */
export const listFor = (recipe: Recipe, { organicFirst, atHome }: PriceSettings): ShoppingList => {
  const list = shoppingList([recipe], { organicFirst, atHome, buyAlso: [], leaveOut: [] });
  if (!list.ok) throw new Error('unreachable: no wish was given that could be unknown');
  return list.value;
};

const LONG = 180;
const duration = (minutes: number): string =>
  minutes < LONG ? `${minutes} min` : `${Math.round(minutes / 30) / 2} hours`;

/** What offers dishes starts with it: `offersIn` of `food-request.ts` reads offers from no other message. */
export const FOOD_MARKER = '🍲';

/**
 * A dish that can be chosen, by the sign before it. `offersIn` of `food-request.ts` reads the sign, the
 * portions and the address back from the message.
 */
export const offer = (
  sign: string,
  recipe: Recipe,
  settings: PriceSettings,
  bookmarked = false,
): string => {
  const list = listFor(recipe, settings);
  const price = listCost(list);
  const plain = listCost(listFor(recipe, { ...settings, organicFirst: false }));
  const cheaper = kroner(plain) === kroner(price) ? '' : `, ${kroner(plain)} not organic`;
  const time = recipe.minutes === null ? '' : `${duration(recipe.minutes)}, `;
  const mark = bookmarked ? ' (your bookmark)' : '';
  const missing =
    list.unavailable.length === 0 ? [] : [`   Not at nemlig.com: ${list.unavailable.join(', ')}`];
  return [
    `${sign}. ${recipe.title.trim()}${mark}: ${time}about ${kroner(price)} for ${recipe.portions} portions${cheaper}`,
    `   ${recipe.url}`,
    ...missing,
  ].join('\n');
};

/** What each dish makes of the order, with all that can come along: the store does not deliver a small one. */
const orderCosts = ({
  dishes,
  burgers,
  low,
  settings,
}: Pick<FoodPlan, 'dishes' | 'burgers' | 'low' | 'settings'>): readonly string[] => {
  const along = [...(burgers === null ? [] : [BURGERS]), ...(hasLow(low) ? [LOW] : [])];
  if (along.length === 0 || dishes.length === 0) return [];
  const beside = lowCost(low) + (burgers === null ? 0 : listCost(listFor(burgers, settings)));
  const costs = dishes.map(
    ({ recipe }, i) => `${i + 1} comes to ${kroner(listCost(listFor(recipe, settings)) + beside)}`,
  );
  return [`• With ${along.join(' and ')}: ${costs.join(', ')}.`];
};

const LOW_USAGE = ` "${LOW}" takes all that runs low: "1, B and ${LOW}", "${LOW} without cola" or just "${LOW}". One thing goes by its name: "1 with cola".`;

export const foodPlanMessage = ({
  friday,
  now,
  settings,
  burgers,
  dishes,
  unread,
  low,
  slots,
  minimum,
}: FoodPlan): string => {
  const onFriday = deliveryFor(slots, friday, now, { withBurgers: true });
  const onSaturday = deliveryFor(slots, friday, now, { withBurgers: false });
  return [
    `${FOOD_MARKER} One dish for Saturday and Sunday`,
    ...(dishes.length === 0 ? ['None of the dishes fits what your note leaves out.'] : []),
    ...dishes.map(({ recipe, bookmarked }, i) =>
      offer(String(i + 1), recipe, settings, bookmarked),
    ),
    ...(unread.length === 0 ? [] : [`Could not be read this time: ${unread.join(', ')}.`]),
    ...(burgers === null
      ? []
      : [
          '',
          '🍔 Burgers on Friday, if you make them yourselves',
          offer(BURGERS, burgers, settings),
        ]),
    ...lowLines(low),
    '',
    '🚚 Delivery',
    ...(onFriday === null ? [] : [`• With burgers: ${slotLine(onFriday)}`]),
    ...(onSaturday === null ? [] : [`• Without: ${slotLine(onSaturday)}`]),
    ...(onFriday === null && onSaturday === null ? [`• ${NO_TIME}`] : []),
    `• nemlig.com delivers from ${kroner(minimum)} of products.`,
    ...orderCosts({ dishes, burgers, low, settings }),
    '',
    `Reply with a number, and B if you want the burgers: "1 and B", "2 without ris" or "3 not organic".${hasLow(low) ? LOW_USAGE : ''} I fill the basket and send the link; you choose the time and pay. Spices and what your note has at home are not in the prices.`,
  ].join('\n');
};
