// ─── What the food desk answers (functional core) ─────────────────────────────

import type { FoodPlanSettings } from './food-plan-note.js';
import {
  FOOD_MARKER,
  FRIDAY_HOURS,
  SATURDAY_HOURS,
  bestSlot,
  listFor,
  offer,
  slotLine,
} from './food-plan.js';
import { addDays } from './household-supply.js';
import type { IsoDate } from './iso-date.js';
import {
  type Basket,
  type DeliverySlot,
  type Packs,
  type Recipe,
  type ShoppingList,
  type Want,
  costOf,
} from './meals.js';
import { kroner } from './spending.js';

const packsLine = (packs: Packs): string =>
  `• ${packs.packs} × ${packs.product.name}${packs.product.size === '' ? '' : `, ${packs.product.size}`}: ${kroner(costOf(packs))}`;

const named = (what: string, names: readonly string[]): readonly string[] =>
  names.length === 0 ? [] : [`${what}: ${names.join(', ')}`];

/** One dish with everything it needs. It can be chosen with a reply, like those of the weekly message. */
export const pricedMessage = (recipe: Recipe, settings: FoodPlanSettings): string => {
  const list = listFor(recipe, settings);
  return [
    `${FOOD_MARKER} What it needs`,
    offer('1', recipe, settings),
    '',
    ...list.buy.map(packsLine),
    '',
    ...named('Probably at home', list.atHome),
    ...named('For you to decide', list.yours),
    'Reply "1" and I put it into the basket.',
  ].join('\n');
};

const basketLines = ({ products, minimum, url }: Basket): readonly string[] => [
  `The basket has ${kroner(products)} of products.`,
  ...(products < minimum
    ? [`${kroner(minimum - products)} more is needed: nemlig.com delivers from ${kroner(minimum)}.`]
    : []),
  url,
];

export const basketMessage = (basket: Basket): string =>
  [
    '🧺 The basket',
    ...basket.lines.map(({ name, packs }) => `• ${packs} × ${name}`),
    ...basketLines(basket),
  ].join('\n');

export type FilledBasket = {
  readonly recipes: readonly Recipe[];
  readonly list: ShoppingList;
  readonly basket: Basket;
  readonly short: readonly Want[];
  readonly withBurgers: boolean;
  readonly friday: IsoDate;
  readonly slots: readonly DeliverySlot[];
  readonly now: string;
};

export const filledMessage = ({
  recipes,
  list,
  basket,
  short,
  withBurgers,
  friday,
  slots,
  now,
}: FilledBasket): string => {
  const slot = withBurgers
    ? bestSlot(slots, friday, FRIDAY_HOURS, now)
    : bestSlot(slots, addDays(friday, 1), SATURDAY_HOURS, now);
  const nameOf = (id: string): string =>
    list.buy.find(({ product }) => product.id === id)?.product.name ?? id;
  return [
    `🧺 In the basket: ${recipes.map(({ title, portions }) => `${title} for ${portions}`).join(' and ')}`,
    ...list.buy.map(packsLine),
    '',
    ...named(
      'Less than needed, sold out or limited',
      short.map(({ productId }) => nameOf(productId)),
    ),
    ...named('Not found, get it yourself', list.unavailable),
    ...named('For you to decide, not in it', list.yours),
    ...named('Probably at home, not in it', list.atHome),
    ...named('Left out', list.leftOut),
    '',
    ...basketLines(basket),
    slot === null ? '🚚 nemlig.com has no time left that fits.' : `🚚 ${slotLine(slot)}`,
    'You choose the time and pay.',
  ].join('\n');
};
