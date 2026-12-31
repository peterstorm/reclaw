// ─── What runs low, for the same order (functional core) ──────────────────────
//
// An order that comes anyway can bring what would be another trip to a shop. The food plan lists the followed
// products that run low, with the store's price, and a reply takes them along. The lines of the message are written and
// read back here, so nothing has to be kept in between.

import type { Receipt } from './groceries.js';
import { type FollowedProduct, type Watchlist, isNamedIn } from './grocery-watchlist.js';
import { supplies } from './household-supply.js';
import type { IsoDate } from './iso-date.js';
import { type Basket, type Extra, type StoreProduct, missingFrom } from './meals.js';
import { type Need, runningLow } from './shopping-trip.js';
import { kroner } from './spending.js';

/** What a reply calls all of it. */
export const LOW = 'low';
/** More would make the message too long to be answered as one. */
const MOST_LISTED = 10;
const MOST_NAMED = 6;

/** A need, and the product of the store that fills it. */
export type NumberedNeed = { readonly need: Need; readonly productId: string };

export type LowNeeds = {
  readonly numbered: readonly NumberedNeed[];
  /** The store's number is not known: neither in the note nor from an order. */
  readonly unnumbered: readonly string[];
  /** Left for another time, since they run out later than those listed. */
  readonly later: readonly string[];
};

/** As `lowIn` reads it back. */
const isStoreNumber = (text: string): boolean => /^\d+$/.test(text);

/** The number in the note, or that of the newest order which had the product. */
const storeNumberOf = ({ boughtAs }: FollowedProduct, orders: readonly Receipt[]): string | null =>
  boughtAs.find(({ store, name }) => store === 'nemlig' && isStoreNumber(name))?.name ??
  orders
    .flatMap(({ lines }) => lines)
    .findLast((line) => isStoreNumber(line.productId) && isNamedIn(boughtAs, 'nemlig', line))
    ?.productId ??
  null;

const nameOf = ({ supply }: Need): string => supply.product.name;

/** Receipts are the oldest first, as the ledger gives them. */
export const lowNeeds = (
  watchlist: Watchlist,
  receipts: readonly Receipt[],
  day: IsoDate,
): LowNeeds => {
  const orders = receipts.filter(({ store }) => store === 'nemlig');
  const needs = runningLow(supplies(watchlist, receipts, day), day).map((need) => ({
    need,
    productId: storeNumberOf(need.supply.product, orders),
  }));
  const numbered = needs.flatMap(({ need, productId }) =>
    productId === null ? [] : [{ need, productId }],
  );
  return {
    numbered: numbered.slice(0, MOST_LISTED),
    unnumbered: needs.filter(({ productId }) => productId === null).map(({ need }) => nameOf(need)),
    later: numbered.slice(MOST_LISTED).map(({ need }) => nameOf(need)),
  };
};

// ─── What the store has of it ─────────────────────────────────────────────────

export type LowItem = { readonly need: Need; readonly product: StoreProduct };

export type RunningLow =
  | (Omit<LowNeeds, 'numbered'> & {
      readonly kind: 'read';
      readonly items: readonly LowItem[];
      /** The store has none today. */
      readonly unavailable: readonly string[];
      /** The store knows no product by this number: it is mistyped, or no longer sold. */
      readonly unknown: readonly NumberedNeed[];
      readonly inBasket: readonly string[];
    })
  /** The note or the store could not be read, which is not the same as nothing running low. */
  | { readonly kind: 'unread'; readonly reason: string };

/** `products` are those the store sells under the numbers of the needs. */
export const lowAtStore = (
  { numbered, ...others }: LowNeeds,
  products: readonly StoreProduct[],
  basket: Pick<Basket, 'lines'>,
): RunningLow => {
  const items: LowItem[] = [];
  const unavailable: string[] = [];
  const unknown: NumberedNeed[] = [];
  const inBasket: string[] = [];
  for (const numberedNeed of numbered) {
    const { need, productId } = numberedNeed;
    const product = products.find(({ id }) => id === productId);
    if (missingFrom(basket, [{ productId, packs: need.pieces }]).length === 0)
      inBasket.push(nameOf(need));
    else if (product === undefined) unknown.push(numberedNeed);
    else if (product.available) items.push({ need, product });
    else unavailable.push(nameOf(need));
  }
  return { kind: 'read', ...others, items, unavailable, unknown, inBasket };
};

const costOf = ({ need, product }: LowItem): number => product.hundredths * need.pieces;

export const lowCost = (low: RunningLow): number =>
  low.kind === 'read' ? low.items.reduce((sum, item) => sum + costOf(item), 0) : 0;

/** Whether a reply can take anything of it along. */
export const hasLow = (low: RunningLow): boolean => low.kind === 'read' && low.items.length > 0;

// ─── In the message ───────────────────────────────────────────────────────────

/** `1,50 l / ex. pant / Brand`: the size comes first, and the rest is for the shelf. */
const sizeOf = ({ size }: StoreProduct): string => size.split(' / ')[0]?.trim() ?? '';
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const itemLine = (item: LowItem): string => {
  const { need, product } = item;
  const [cost, usual] = [kroner(costOf(item)), kroner(need.supply.usuallyPaid * need.pieces)];
  const called = [product.name, sizeOf(product), `no. ${product.id}`].filter((part) => part !== '');
  return oneLine(
    `• ${need.pieces} × ${nameOf(need)}: ${cost}${usual === cost ? '' : `, usually ${usual}`} (${called.join(', ')})`,
  );
};
const ITEM_LINE = /^• ([1-9]\d*) × (.+?): [\d,]+ kr(?:, usually [\d,]+ kr)? \((.+), no\. (\d+)\)$/;

/** A name in the note can have a comma. */
const named = (what: string, names: readonly string[]): readonly string[] =>
  names.length === 0
    ? []
    : [
        `${what}: ${names.slice(0, MOST_NAMED).join('; ')}${names.length > MOST_NAMED ? ` and ${names.length - MOST_NAMED} more` : ''}`,
      ];

/** The part of the food plan about it. Nothing when nothing runs low. */
export const lowLines = (low: RunningLow): readonly string[] => {
  if (low.kind === 'unread')
    return ['', `🧺 What runs low could not be read this time: ${low.reason}`];
  const lines = [
    ...low.items.map(itemLine),
    ...(hasLow(low) ? [`About ${kroner(lowCost(low))} together.`] : []),
    ...named('Not at nemlig.com today', low.unavailable),
    ...named(
      'nemlig.com has no product with this number, ask me to find it',
      low.unknown.map(({ need, productId }) => `${nameOf(need)} (${productId})`),
    ),
    ...named('In the basket already', low.inBasket),
    ...named('Also low, for another time', low.later),
    ...named('No nemlig.com number in your note yet, ask me to find it', low.unnumbered),
  ];
  return lines.length === 0
    ? []
    : ['', '🧺 Probably running low, to add to the same order', ...lines];
};

/** The products a food plan lists as running low. The other side of `lowLines`. */
export const lowIn = (message: string): readonly Extra[] =>
  message.split('\n').flatMap((line) => {
    const item = ITEM_LINE.exec(line);
    if (item === null) return [];
    const [, packs, name = '', atStore = '', productId = ''] = item;
    return [{ productId, packs: Number(packs), name, atStore }];
  });
