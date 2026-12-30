// ─── The shopping trip (functional core) ──────────────────────────────────────
//
// The one or two shops where what is running low is cheapest. Fewer trips come before lower prices: each
// extra trip ends with more in the basket than was on the list.

import { pricesOf } from './good-prices.js';
import type { Watchlist } from './grocery-watchlist.js';
import { type Supply, addDays } from './household-supply.js';
import type { IsoDate } from './iso-date.js';
import { type Shop, type ShopPrice, costOf } from './shop-prices.js';

const WEEK_DAYS = 7;
/** What makes a second shop worth it: so much saved, or so many things the first does not have. */
const WORTH_A_TRIP = 25_00;
const WORTH_A_TRIP_ITEMS = 2;
/** What makes another shop worth a word. */
const WORTH_A_WORD = 5_00;

export type Need = {
  readonly supply: Supply;
  /** Enough for a week. */
  readonly pieces: number;
};

/** What probably runs out within a week, the first to do so first. */
export const runningLow = (bought: readonly Supply[], day: IsoDate): readonly Need[] =>
  bought
    .flatMap((supply) => {
      const { habit } = supply;
      if (habit === null || habit.runsOut > addDays(day, WEEK_DAYS)) return [];
      return [{ need: { supply, pieces: Math.ceil(habit.perWeek) }, runsOut: habit.runsOut }];
    })
    .sort((a, b) => (a.runsOut < b.runsOut ? -1 : 1))
    .map(({ need }) => need);

type Offer = { readonly shop: Shop; readonly need: Need; readonly hundredths: number };

export type TripItem = Offer & {
  /** Another shop of the note where it costs clearly less today. */
  readonly cheaper: Offer | null;
};
export type Stop = { readonly shop: Shop; readonly items: readonly TripItem[] };

export type Trip = {
  /** One shop, two when the second is worth it, or none when no shop's price is known. */
  readonly stops: readonly Stop[];
  /** Not in these shops, as far as the prices tell, and the cheapest shop that has it. */
  readonly elsewhere: readonly { readonly need: Need; readonly cheapest: Offer | null }[];
};

const cheapestIn = (offers: readonly Offer[], shops: readonly Shop[]): readonly Offer[] =>
  [
    ...Map.groupBy(
      offers.filter(({ shop }) => shops.includes(shop)),
      ({ need }) => need,
    ),
  ].flatMap(([, same]) =>
    same.reduce((best, offer) => (offer.hundredths < best.hundredths ? offer : best)),
  );

const costOfAll = (offers: readonly Offer[]): number =>
  offers.reduce((sum, { hundredths }) => sum + hundredths, 0);

/** The most of the list first, then the lowest price. */
const bestOf = (offers: readonly Offer[], choices: readonly (readonly Shop[])[]) =>
  choices
    .map((shops) => ({ shops, basket: cheapestIn(offers, shops) }))
    .sort(
      (a, b) => b.basket.length - a.basket.length || costOfAll(a.basket) - costOfAll(b.basket),
    )[0];

export const planTrip = (
  needs: readonly Need[],
  watchlist: Watchlist,
  prices: readonly ShopPrice[],
  day: IsoDate,
): Trip => {
  const offers = needs.flatMap((need) =>
    pricesOf(need.supply.product, watchlist, prices, day).map((price) => ({
      shop: price.shop,
      need,
      hundredths: costOf(price, need.pieces),
    })),
  );
  const { shops } = watchlist;
  const cheapest = new Map(cheapestIn(offers, shops).map((offer) => [offer.need, offer]));
  const one = bestOf(
    offers,
    shops.map((shop) => [shop]),
  );
  if (one === undefined || one.basket.length === 0)
    return { stops: [], elsewhere: needs.map((need) => ({ need, cheapest: null })) };
  // The second is added to the best single shop, and does not replace it.
  const two = bestOf(
    offers,
    shops.filter((shop) => !one.shops.includes(shop)).map((shop) => [...one.shops, shop]),
  );
  const inOne = new Set(one.basket.map(({ need }) => need));
  const isWorthIt = ({ basket }: { readonly basket: readonly Offer[] }): boolean =>
    basket.length - one.basket.length >= WORTH_A_TRIP_ITEMS ||
    costOfAll(one.basket) - costOfAll(basket.filter(({ need }) => inOne.has(need))) >= WORTH_A_TRIP;
  const { shops: chosen, basket } = two !== undefined && isWorthIt(two) ? two : one;
  const bought = new Set(basket.map(({ need }) => need));
  return {
    stops: chosen.map((shop) => ({
      shop,
      items: basket
        .filter((offer) => offer.shop === shop)
        .map((offer) => {
          const best = cheapest.get(offer.need) ?? offer;
          const saves = offer.hundredths - best.hundredths;
          return { ...offer, cheaper: saves >= WORTH_A_WORD ? best : null };
        }),
    })),
    elsewhere: needs
      .filter((need) => !bought.has(need))
      .map((need) => ({ need, cheapest: cheapest.get(need) ?? null })),
  };
};
