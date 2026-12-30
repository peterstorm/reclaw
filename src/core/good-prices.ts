// ─── Good prices (functional core) ────────────────────────────────────────────
//
// Which followed products are clearly cheaper today than the user usually pays, and the message about
// those that were not yesterday.

import type { FollowedProduct, Watchlist } from './grocery-watchlist.js';
import type { Supply } from './household-supply.js';
import type { IsoDate } from './iso-date.js';
import { SHOPS, type ShopPrice, exactKroner, holdsOn, median, priceEach } from './shop-prices.js';
import { shortDay } from './spending.js';

/** An offer must be this much below what is usual, or half the shelf is "on offer" each week. */
const GOOD_SHARE = 0.8;
/** And save this much a piece: a fifth off a banana is no reason to go. */
const LEAST_SAVING = 200;
const SHOPS_LISTED = 3;

type Usual = {
  /** `paid`: from the user's receipts. `shops`: what shops ask that have no offer on it. */
  readonly from: 'paid' | 'shops';
  readonly hundredths: number;
};

export type GoodPrice = {
  readonly product: FollowedProduct;
  readonly price: ShopPrice;
  readonly usual: Usual;
};

/** Today's prices of a product in the shops of the note, the cheapest first. */
export const pricesOf = (
  { priceIds }: FollowedProduct,
  { shops }: Watchlist,
  prices: readonly ShopPrice[],
  day: IsoDate,
): readonly ShopPrice[] =>
  prices
    .filter((p) => priceIds.includes(p.productId) && shops.includes(p.shop) && holdsOn(p, day))
    .sort((a, b) => priceEach(a) - priceEach(b));

const usualFor = (
  product: FollowedProduct,
  supply: Supply | undefined,
  prices: readonly ShopPrice[],
): Usual | null => {
  if (supply !== undefined) return { from: 'paid', hundredths: supply.usuallyPaid };
  const normal = prices.filter((p) => product.priceIds.includes(p.productId) && p.offer === null);
  const hundredths = median(normal.map((p) => p.hundredths));
  return hundredths === null ? null : { from: 'shops', hundredths };
};

export const goodPrices = (
  watchlist: Watchlist,
  bought: readonly Supply[],
  prices: readonly ShopPrice[],
  day: IsoDate,
): readonly GoodPrice[] =>
  watchlist.products.flatMap((product) => {
    const usual = usualFor(
      product,
      bought.find((supply) => supply.product === product),
      prices,
    );
    if (usual === null) return [];
    const most = Math.min(usual.hundredths * GOOD_SHARE, usual.hundredths - LEAST_SAVING);
    return pricesOf(product, watchlist, prices, day)
      .filter((price) => priceEach(price) <= most)
      .map((price) => ({ product, price, usual }));
  });

const dealKey = ({ price }: GoodPrice): string =>
  `${price.productId}|${price.shop}|${priceEach(price)}`;

/** Those that were not good before: each offer is told once, on its first day. */
export const newlyGood = (
  today: readonly GoodPrice[],
  before: readonly GoodPrice[],
): readonly GoodPrice[] => {
  const known = new Set(before.map(dealKey));
  return today.filter((good) => !known.has(dealKey(good)));
};

const priceText = (price: ShopPrice): string => {
  const { multiBuy, offer, shop } = price;
  const each = priceEach(price);
  const amount =
    multiBuy !== null && each < price.hundredths
      ? `${exactKroner(each)} each if you buy ${multiBuy.quantity}`
      : exactKroner(each);
  const until = offer?.to == null ? '' : ` until ${shortDay(offer.to)}`;
  return `${amount} at ${SHOPS[shop]}${until}`;
};

const usualText = ({ from, hundredths }: Usual): string =>
  from === 'paid'
    ? `You usually pay ${exactKroner(hundredths)}.`
    : `Normally about ${exactKroner(hundredths)}.`;

/** One line per product, with its cheapest shops. */
export const goodPriceLines = (good: readonly GoodPrice[]): readonly string[] =>
  [...Map.groupBy(good, ({ product }) => product)].flatMap(([product, same]) => {
    const [best] = same;
    if (best === undefined) return [];
    // One shop can list a product twice.
    const shops = [...new Map([...same].reverse().map((g) => [g.price.shop, g.price])).values()]
      .sort((a, b) => priceEach(a) - priceEach(b))
      .slice(0, SHOPS_LISTED);
    return [`• ${product.name}: ${shops.map(priceText).join(', ')}. ${usualText(best.usual)}`];
  });

/** Null: nothing is newly cheap, so there is no message. */
export const priceAlert = (good: readonly GoodPrice[]): string | null =>
  good.length === 0
    ? null
    : ['🏷️ New good prices, for your next trip', ...goodPriceLines(good)].join('\n');
