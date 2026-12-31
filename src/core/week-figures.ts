// ─── The food of one week in figures (functional core) ────────────────────────
//
// A week runs from Monday to Sunday, by the day of purchase. What was bought for the food budget, and
// what that leaves of the user's goals.

import type { LedgerTransaction } from './bank.js';
import type { WeeklyGoals } from './grocery-watchlist.js';
import { addDays } from './household-supply.js';
import type { IsoDate } from './iso-date.js';
import { type Category, type CategoryRules, FOOD } from './spending-categories.js';
import {
  CURRENCY,
  type Coverage,
  type LedgerView,
  type Period,
  coverageOf,
  inCategories,
  kroner,
  plural,
  purchasesInShops,
  spentOn,
  total,
  within,
} from './spending.js';

export type WeekFigures = {
  readonly week: Period;
  /** In days of purchase, as the week is. */
  readonly coverage: Coverage;
  readonly food: number;
  readonly inShops: number;
  readonly delivered: number;
  readonly takeaway: number;
  /** In shops. */
  readonly purchases: number;
  /** Null: there is no budget, or days are missing, which would look like money that was not spent. */
  readonly leftOfBudget: number | null;
};

const mondayOf = (day: IsoDate): IsoDate =>
  addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

/** The week this day is in. */
const weekOf = (day: IsoDate): Period => {
  const from = mondayOf(day);
  return { from, to: addDays(from, 6) };
};

/**
 * When the purchases of a week are booked: mostly on the next working day, so Monday has what was bought
 * from Friday to Sunday. Counted by the day of booking, a week would begin with the weekend before it.
 * After a Monday that is a holiday, that weekend is booked on Tuesday and counts in the week after.
 */
const bookingOf = ({ from, to }: Period): Period => ({
  from: addDays(from, 1),
  to: addDays(to, 1),
});

/** Most purchases are booked the day after, and read the morning after that. */
const DAYS_TO_THE_NEWS = 2;

/**
 * The week a morning's message can tell of: that of the newest purchases the bank has booked. So Tuesday
 * closes the week before, and Wednesday opens the new one.
 */
export const weekToldOn = (day: IsoDate): Period => weekOf(addDays(day, -DAYS_TO_THE_NEWS));

/** Newest first, from this week back to the one the ledger starts in. */
export const weeksSince = (firstDay: IsoDate, today: IsoDate): readonly Period[] => {
  const weeks: Period[] = [];
  let week = weekOf(today);
  while (bookingOf(week).to >= firstDay) {
    weeks.push(week);
    week = weekOf(addDays(week.from, -7));
  }
  return weeks;
};

/** Days that are missing would look like money that was not spent. */
export const isWhole = ({ startsOn, complete }: Coverage): boolean => startsOn === null && complete;

const leftOrOver = (left: number, words: (size: number) => string): string =>
  left >= 0 ? `${words(left)} left` : `${words(-left)} over`;

/**
 * What the food of some days leaves of each goal the user has set. Nothing when days are missing: no goal
 * may look met because a payment was not read.
 */
export const goalLines = (
  { food, purchases, whole }: Pick<WeekFigures, 'food' | 'purchases'> & { readonly whole: boolean },
  { weeklyBudget, weeklyPurchases }: WeeklyGoals,
): readonly string[] => {
  if (!whole) return [];
  return [
    ...(weeklyBudget === null
      ? []
      : [`Budget ${kroner(weeklyBudget)}: ${leftOrOver(weeklyBudget - food, kroner)}`]),
    ...(weeklyPurchases === null
      ? []
      : [
          `Goal ${plural(weeklyPurchases, 'purchase', 'purchases')} in shops: ${purchases} made, ${leftOrOver(weeklyPurchases - purchases, String)}`,
        ]),
  ];
};

export const weekFigures = (
  week: Period,
  {
    today,
    bank,
    firstDay,
    rules,
    weeklyBudget,
  }: {
    readonly today: IsoDate;
    readonly bank: LedgerView;
    readonly firstDay: IsoDate;
    readonly rules: CategoryRules;
    readonly weeklyBudget: number | null;
  },
): WeekFigures => {
  const isSpent = ({ state, currency }: LedgerTransaction) =>
    state === 'booked' && currency === CURRENCY;
  const booking = bookingOf(week);
  const spent = spentOn(within(bank.transactions, booking).filter(isSpent), rules);
  const inCategory = (category: Category) => inCategories(spent, new Set([category]));
  const food = total(inCategories(spent, FOOD));
  const booked = coverageOf(booking, today, bank, firstDay);
  const startsOn = booked.startsOn === null ? null : addDays(booked.startsOn, -1);
  const coverage = { ...booked, startsOn };
  return {
    week,
    coverage,
    food,
    inShops: total(inCategory('groceries')),
    delivered: total(inCategory('delivered')),
    takeaway: total(inCategory('eating-out')),
    purchases: purchasesInShops(spent),
    leftOfBudget: weeklyBudget === null || !isWhole(coverage) ? null : weeklyBudget - food,
  };
};
