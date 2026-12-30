// ─── The food week (functional core) ──────────────────────────────────────────
//
// The Sunday message: what the week's food cost, what is probably running low, and where to buy it in
// one trip.

import { spendingByPayee } from './bank.js';
import { goodPriceLines, goodPrices } from './good-prices.js';
import type { Receipt } from './groceries.js';
import type { Watchlist } from './grocery-watchlist.js';
import {
  type Suggestion,
  type Supply,
  addDays,
  suggestions,
  supplies,
} from './household-supply.js';
import type { IsoDate } from './iso-date.js';
import { type PriceError, SHOPS, type ShopPrice, describePriceError } from './shop-prices.js';
import { type Need, type Trip, planTrip, runningLow } from './shopping-trip.js';
import { CATEGORY_TITLES, type CategoryRules, FOOD } from './spending-categories.js';
import {
  CURRENCY,
  type LedgerView,
  categorised,
  covers,
  firstDayOf,
  kroner,
  plural,
  shortDay,
  spendingByCategory,
  total,
} from './spending.js';
import type { Result } from './types.js';

const WEEK_DAYS = 7;
/** A usual week is the average of these. */
const WEEKS_BEFORE = 4;
const LISTED = 8;

export type FoodWeekView = {
  readonly bank: LedgerView;
  readonly rules: CategoryRules;
  readonly watchlist: Watchlist;
  readonly receipts: readonly Receipt[];
  readonly prices: Result<readonly ShopPrice[], PriceError>;
};

// ─── What it cost ─────────────────────────────────────────────────────────────

type Week = { readonly from: IsoDate; readonly to: IsoDate };

const weekBefore = (day: IsoDate, weeks: number): Week => ({
  from: addDays(day, -weeks * WEEK_DAYS - WEEK_DAYS + 1),
  to: addDays(day, -weeks * WEEK_DAYS),
});

const moneyLines = (
  day: IsoDate,
  { bank, rules, watchlist: { weeklyBudget } }: FoodWeekView,
): readonly string[] => {
  const booked = bank.transactions.filter((t) => t.state === 'booked');
  const inKroner = booked.filter((t) => t.currency === CURRENCY);
  const foodIn = ({ from, to }: Week) => {
    const days = inKroner.filter(({ date }) => date >= from && date <= to);
    return categorised(spendingByCategory(spendingByPayee(days), rules)).filter(({ category }) =>
      FOOD.has(category),
    );
  };
  const week = weekBefore(day, 0);
  const food = foodIn(week);
  const spent = total(food);
  const firstDay = firstDayOf(booked);
  const earlier = Array.from({ length: WEEKS_BEFORE }, (_, i) => weekBefore(day, i + 1)).filter(
    (before) => covers({ ...before, readBy: addDays(before.to, 1) }, bank, firstDay),
  );
  const usual = earlier.reduce((sum, before) => sum + total(foodIn(before)), 0) / earlier.length;
  const left = (weeklyBudget ?? 0) - spent;
  return [
    `🍽️ Food booked ${shortDay(week.from)} to ${shortDay(week.to)}: ${kroner(spent)}`,
    ...food.map(({ category, hundredths, count }) => {
      const each = count > 1 ? `, ${kroner(hundredths / count)} each` : '';
      return `• ${CATEGORY_TITLES[category]}: ${kroner(hundredths)}, ${plural(count, 'purchase', 'purchases')}${each}`;
    }),
    ...(earlier.length === 0
      ? []
      : [`${plural(earlier.length, 'week', 'weeks')} before: ${kroner(usual)} a week`]),
    ...(weeklyBudget === null
      ? []
      : [
          `Budget ${kroner(weeklyBudget)}: ${left >= 0 ? `${kroner(left)} left` : `${kroner(-left)} over`}`,
        ]),
    ...(covers({ ...week, readBy: day }, bank, firstDay)
      ? []
      : ['Not complete: the bank was not read for all of these days.']),
  ];
};

// ─── What to buy, and where ───────────────────────────────────────────────────

const amountOf = ({ supply, pieces }: Need): string =>
  pieces === 1 ? supply.product.name : `${pieces} × ${supply.product.name}`;

const namesOf = (needs: readonly Need[]): string => needs.map(amountOf).join(', ');

const stopLines = (stops: Trip['stops']): readonly string[] =>
  stops.flatMap(({ shop, items }) => [
    `${SHOPS[shop]}, about ${kroner(total(items))}`,
    ...items.map(({ need, hundredths, cheaper }) => {
      const usual = need.supply.usuallyPaid * need.pieces;
      const compared =
        kroner(usual) === kroner(hundredths) ? 'as usual' : `usually ${kroner(usual)}`;
      const other =
        cheaper === null ? '' : `, ${kroner(cheaper.hundredths)} at ${SHOPS[cheaper.shop]}`;
      return `• ${amountOf(need)}: ${kroner(hundredths)} (${compared}${other})`;
    }),
  ]);

const elsewhereLines = (elsewhere: Trip['elsewhere']): readonly string[] => {
  const priced = elsewhere.flatMap(({ need, cheapest }) =>
    cheapest === null
      ? []
      : [`${amountOf(need)} (${kroner(cheapest.hundredths)} at ${SHOPS[cheapest.shop]})`],
  );
  const unpriced = elsewhere.filter(({ cheapest }) => cheapest === null).map(({ need }) => need);
  return [
    ...(priced.length === 0 ? [] : [`Not there: ${priced.join(', ')}`]),
    ...(unpriced.length === 0 ? [] : [`No price known: ${namesOf(unpriced)}`]),
  ];
};

const tripLines = (
  day: IsoDate,
  bought: readonly Supply[],
  { watchlist, prices }: FoodWeekView,
): readonly string[] => {
  const needs = runningLow(bought, day);
  const heading = ['', '🛒 Probably running low'];
  if (!prices.ok) {
    const failure = `No prices today: ${describePriceError(prices.error)}.`;
    return needs.length === 0 ? ['', failure] : [...heading, namesOf(needs), failure];
  }
  const { stops, elsewhere } = planTrip(needs, watchlist, prices.value, day);
  const low = new Set(needs.map(({ supply }) => supply.product));
  const chosen = new Set(stops.map(({ shop }) => shop));
  // Only where the user goes anyway: another shop would be another trip.
  const more = goodPrices(watchlist, bought, prices.value, day).filter(
    ({ product, price }) => !low.has(product) && (chosen.size === 0 || chosen.has(price.shop)),
  );
  return [
    ...(needs.length === 0 ? [] : heading),
    ...stopLines(stops),
    ...elsewhereLines(elsewhere),
    ...(more.length === 0
      ? []
      : ['', chosen.size === 0 ? '🏷️ Good prices' : '🏷️ Also cheap there', ...goodPriceLines(more)]),
  ];
};

const suggestionLines = (unlisted: readonly Suggestion[]): readonly string[] => {
  if (unlisted.length === 0) return [];
  const listed = unlisted.slice(0, LISTED).map(({ as, times }) => `${as} (${times}×)`);
  const more = unlisted.length - listed.length;
  return [
    '',
    `You often buy, and I do not follow: ${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}. Tell me which to follow and which to leave out.`,
  ];
};

/** The message for the seven days that end on this one. */
export const foodWeek = (day: IsoDate, view: FoodWeekView): string => {
  const bought = supplies(view.watchlist, view.receipts, day);
  return [
    ...moneyLines(day, view),
    ...tripLines(day, bought, view),
    ...suggestionLines(suggestions(view.watchlist, view.receipts, day)),
  ].join('\n');
};
