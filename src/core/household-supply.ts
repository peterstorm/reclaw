// ─── Household supply (functional core) ───────────────────────────────────────
//
// What the receipts say about a product: what the user usually pays, how fast it goes, and when it
// has probably run out.

import { MS_PER_DAY } from './credential-health.js';
import { type Receipt, type ReceiptLine, STORES, type Store } from './groceries.js';
import { type FollowedProduct, type Watchlist, isNamedIn } from './grocery-watchlist.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';
import { median } from './shop-prices.js';

/** Older purchases are another season: other prices, other habits. */
const LOOK_BACK_DAYS = 180;
/** Fewer days than this are no habit. */
export const HABIT_DAYS = 3;
/** The purchases that "usually" is about. */
const RECENT_PURCHASES = 10;
/** After so many of its usual gaps without one, the user has stopped buying a product. */
const LAPSED_GAPS = 3;
const SHORTEST_GAP_DAYS = 7;

export const addDays = (day: IsoDate, days: number): IsoDate =>
  isoDateSchema.parse(
    new Date(Date.parse(day) + Math.round(days) * MS_PER_DAY).toISOString().slice(0, 10),
  );

const daysBetween = (from: IsoDate, to: IsoDate): number =>
  (Date.parse(to) - Date.parse(from)) / MS_PER_DAY;

export type Supply = {
  readonly product: FollowedProduct;
  /** On how many days it was bought. */
  readonly times: number;
  readonly lastBought: IsoDate;
  /** For one piece. */
  readonly usuallyPaid: number;
  /** Null: bought too seldom to say, or not any more. */
  readonly habit: { readonly perWeek: number; readonly runsOut: IsoDate } | null;
};

type Bought = { readonly date: IsoDate; readonly store: Store; readonly line: ReceiptLine };

const boughtSince = (receipts: readonly Receipt[], day: IsoDate): readonly Bought[] => {
  const from = addDays(day, -LOOK_BACK_DAYS);
  return receipts
    .filter(({ date }) => date >= from && date <= day)
    .flatMap(({ date, store, lines }) => lines.map((line) => ({ date, store, line })));
};

/** What was kept of each day's shopping, oldest first. A returned item is a line of minus one. */
const piecesPerDay = (bought: readonly Bought[]): readonly (readonly [IsoDate, number])[] =>
  [...Map.groupBy(bought, ({ date }) => date)]
    .map(([date, same]) => [date, same.reduce((sum, { line }) => sum + line.quantity, 0)] as const)
    .filter(([, pieces]) => pieces > 0)
    .sort(([a], [b]) => (a < b ? -1 : 1));

const habitOf = (days: readonly (readonly [IsoDate, number])[], day: IsoDate): Supply['habit'] => {
  const first = days[0];
  const last = days.at(-1);
  if (first === undefined || last === undefined || days.length < HABIT_DAYS) return null;
  const span = daysBetween(first[0], last[0]);
  const gap = Math.max(span / (days.length - 1), SHORTEST_GAP_DAYS);
  if (daysBetween(last[0], day) > LAPSED_GAPS * gap) return null;
  // The last purchase is what is being used now, so only those before it show the pace.
  const perDay = days.slice(0, -1).reduce((sum, [, pieces]) => sum + pieces, 0) / span;
  return { perWeek: perDay * 7, runsOut: addDays(last[0], last[1] / perDay) };
};

/** Null: not bought in the last half year. */
const supplyOf = (
  product: FollowedProduct,
  all: readonly Bought[],
  day: IsoDate,
): Supply | null => {
  const bought = all.filter(({ store, line }) => isNamedIn(product.boughtAs, store, line));
  const days = piecesPerDay(bought);
  const usuallyPaid = median(
    bought
      .filter(({ line }) => line.quantity > 0 && line.hundredths > 0)
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .slice(0, RECENT_PURCHASES)
      .map(({ line }) => line.hundredths / line.quantity),
  );
  const lastBought = days.at(-1)?.[0];
  if (lastBought === undefined || usuallyPaid === null) return null;
  return { product, times: days.length, lastBought, usuallyPaid, habit: habitOf(days, day) };
};

/** The followed products that were bought lately, in the order of the note. */
export const supplies = (
  { products }: Watchlist,
  receipts: readonly Receipt[],
  day: IsoDate,
): readonly Supply[] => {
  const bought = boughtSince(receipts, day);
  return products.flatMap((product) => supplyOf(product, bought, day) ?? []);
};

export type Suggestion = {
  /** As a line of the note names it: `Coop: SOME NAME`. */
  readonly as: string;
  readonly times: number;
};

/** What is bought again and again and the note says nothing about, the most frequent first. */
export const suggestions = (
  { products, notFollowed }: Watchlist,
  receipts: readonly Receipt[],
  day: IsoDate,
): readonly Suggestion[] => {
  const known = [...notFollowed, ...products.flatMap(({ boughtAs }) => boughtAs)];
  const bought = boughtSince(receipts, day).filter(
    ({ store, line }) => !isNamedIn(known, store, line),
  );
  return [...Map.groupBy(bought, ({ store, line }) => `${store}|${line.productId}`).values()]
    .flatMap((same) => {
      const newest = same.at(-1);
      const days = piecesPerDay(same);
      return newest === undefined || habitOf(days, day) === null
        ? []
        : [{ as: `${STORES[newest.store]}: ${newest.line.name}`, times: days.length }];
    })
    .sort((a, b) => b.times - a.times);
};
