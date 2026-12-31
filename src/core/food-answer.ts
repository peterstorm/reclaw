// ─── What the food desk answers (functional core) ─────────────────────────────

import type { FoodPlanSettings } from './food-plan-note.js';
import {
  FOOD_MARKER,
  NO_TIME,
  deliveryFor,
  listFor,
  notForUsIn,
  offer,
  slotLine,
} from './food-plan.js';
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
import type { Result } from './types.js';

const packsLine = (packs: Packs): string =>
  `• ${packs.packs} × ${packs.product.name}${packs.product.size === '' ? '' : `, ${packs.product.size}`}: ${kroner(costOf(packs))}`;

const named = (what: string, names: readonly string[]): readonly string[] =>
  names.length === 0 ? [] : [`${what}: ${names.join(', ')}`];

/** The user chose the dish, so it is not refused. But the note can hold an allergy, so it is never passed over. */
const warnings = (
  recipes: readonly Recipe[],
  settings: Pick<FoodPlanSettings, 'notForUs'>,
): readonly string[] =>
  recipes.flatMap((recipe) => {
    const words = notForUsIn(recipe, settings);
    return words.length === 0
      ? []
      : [`⚠️ ${recipe.title} has what your note says is not for you: ${words.join(', ')}`];
  });

/** One dish with everything it needs. It can be chosen with a reply, like those of the weekly message. */
export const pricedMessage = (recipe: Recipe, settings: FoodPlanSettings): string => {
  const list = listFor(recipe, settings);
  return [
    `${FOOD_MARKER} What it needs`,
    offer('1', recipe, settings),
    ...warnings([recipe], settings),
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
  /** An error says why the times could not be read, which is not the same as none being left. */
  readonly slots: Result<readonly DeliverySlot[], string>;
  readonly now: string;
  readonly settings: Pick<FoodPlanSettings, 'notForUs'>;
};

const filledWith = (
  recipes: readonly Recipe[],
  { beside }: Pick<ShoppingList, 'beside'>,
): string => {
  const parts = [
    ...recipes.map(({ title, portions }) => `${title} for ${portions}`),
    ...(beside.length === 0 ? [] : ['what runs low']),
  ];
  return parts.length === 0 ? 'nothing new' : parts.join(' and ');
};

const deliveryLine = ({
  slots,
  friday,
  now,
  withBurgers,
}: Pick<FilledBasket, 'slots' | 'friday' | 'now' | 'withBurgers'>): string => {
  if (!slots.ok) return `🚚 The delivery times could not be read: ${slots.error}`;
  const slot = deliveryFor(slots.value, friday, now, { withBurgers });
  return `🚚 ${slot === null ? NO_TIME : slotLine(slot)}`;
};

export const filledMessage = ({
  recipes,
  list,
  basket,
  short,
  settings,
  ...delivery
}: FilledBasket): string => {
  const nameOf = (id: string): string =>
    list.buy.find(({ product }) => product.id === id)?.product.name ??
    list.beside.find(({ productId }) => productId === id)?.name ??
    id;
  return [
    `🧺 In the basket: ${filledWith(recipes, list)}`,
    ...warnings(recipes, settings),
    ...list.buy.map(packsLine),
    ...list.beside.map(({ packs, name, atStore }) => `• ${packs} × ${name} (${atStore})`),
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
    deliveryLine(delivery),
    'You choose the time and pay.',
  ].join('\n');
};
